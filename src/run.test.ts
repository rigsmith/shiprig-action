import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as core from "@actions/core";
import * as github from "@actions/github";
import { commitChangesSinceBase } from "@changesets/ghcommit";
import type { Changeset } from "@changesets/types";
import { writeChangeset } from "@changesets/write";
import { exec } from "tinyexec";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHub } from "./github.ts";
import {
  branchSlug,
  firstReleases,
  publishDecision,
  releaseTitle,
  runPublish,
  runVersion,
  releaseAsArgs,
} from "./run.ts";
import type { ShiprigPackage } from "./shiprig.ts";
import { gitdir } from "./test-utils.ts";

vi.mock("@actions/github", () => ({
  context: {
    repo: {
      owner: "changesets",
      repo: "action",
    },
    ref: "refs/heads/some-branch",
    sha: "xeac7",
  },
  getOctokit: () => ({
    rest: mockedGithubMethods,
    graphql: mockedGraphql,
  }),
}));
vi.mock("@actions/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@actions/core")>()),
  error: vi.fn(),
  notice: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("@changesets/ghcommit");

let mockedGithubMethods = {
  pulls: {
    create: vi.fn(),
    list: vi.fn(),
    update: vi.fn(),
  },
  repos: {
    createRelease: vi.fn(),
    // The release commit, for "released in" comments: no changesets consumed.
    getCommit: vi.fn(() =>
      Promise.resolve({ data: { parents: [{ sha: "parent" }], files: [] } }),
    ),
    // A changelog's history, where the release commit is looked for: none.
    listCommits: vi.fn((_: { path: string }) => Promise.resolve({ data: [] })),
  },
  git: {
    getRef: vi.fn(),
  },
  issues: {
    listComments: vi.fn(() => Promise.resolve({ data: [] })),
    createComment: vi.fn((_: { issue_number: number }) =>
      Promise.resolve({ data: {} }),
    ),
  },
};
let mockedGraphql = vi.fn();

const nodeModulesDir = path.join(import.meta.dirname, "..", "node_modules");

function createSimpleProjectFixture() {
  return gitdir({
    node_modules: (api) => api.symlink(nodeModulesDir),
    ".changeset/config.json": JSON.stringify({}),
    "packages/pkg-a/package.json": JSON.stringify({
      name: "changesets-dev-simple-project-pkg-a",
      version: "1.0.0",
      dependencies: {
        "changesets-dev-simple-project-pkg-b": "1.0.0",
      },
    }),
    "packages/pkg-b/package.json": JSON.stringify({
      name: "changesets-dev-simple-project-pkg-b",
      version: "1.0.0",
    }),
    "package.json": JSON.stringify({
      name: "simple-project",
      version: "1.0.0",
      private: true,
      workspaces: ["packages/*"],
    }),
    "package-lock.json": "",
  });
}

function createIgnoredPackageFixture() {
  return gitdir({
    node_modules: (api) => api.symlink(nodeModulesDir),
    ".changeset/config.json": JSON.stringify({
      ignore: ["changesets-dev-ignored-package-pkg-a"],
    }),
    "packages/pkg-a/package.json": JSON.stringify({
      name: "changesets-dev-ignored-package-pkg-a",
      version: "1.0.0",
      dependencies: {
        "changesets-dev-ignored-package-pkg-b": "1.0.0",
      },
    }),
    "packages/pkg-b/package.json": JSON.stringify({
      name: "changesets-dev-ignored-package-pkg-b",
      version: "1.0.0",
    }),
    "package.json": JSON.stringify({
      name: "ignored-package",
      version: "1.0.0",
      private: true,
      workspaces: ["packages/*"],
    }),
    "package-lock.json": "",
  });
}

const writeChangesets = (changesets: Changeset[], cwd: string) => {
  return Promise.all(changesets.map((commit) => writeChangeset(commit, cwd)));
};

const createGithub = (cwd: string) =>
  new GitHub({
    cwd,
    githubToken: "@@GITHUB_TOKEN",
    pushWithGitCli: false,
  });

async function updateGithubContext(cwd: string) {
  const head = await exec("git", ["rev-parse", "HEAD"], {
    nodeOptions: { cwd },
  });
  github.context.sha = head.stdout.trim();
}

function resetGithubContext() {
  github.context.sha = "xeac7";
}

beforeEach(() => {
  vi.clearAllMocks();
  // The base branch still points at this run's commit unless a test says
  // otherwise. Reset, not just cleared, so a response one test queued and
  // didn't use can't reach the next.
  mockedGithubMethods.git.getRef
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve({ data: { object: { sha: github.context.sha } } }),
    );
  // Every listing of the version PR sees the same PRs unless a test says
  // otherwise; none by default.
  mockedGithubMethods.pulls.list
    .mockReset()
    .mockImplementation(() => ({ data: [] }));
  resetGithubContext();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("publish", () => {
  it("warns when a custom publish script does not create the output file", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    const result = await runPublish({
      script: 'node -e "void 0"',
      github: createGithub(cwd),
      createGithubReleases: true,
      pushGitTags: true,
      cwd,
    });

    expect(result).toEqual({ published: false, exitCode: 0 });
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        "GitHub releases and git tags cannot be created without this output",
      ),
    );
  });

  it("throws when the built-in publish command does not create the output file", async () => {
    // A stand-in shiprig that publishes nothing and writes no tag events:
    // the real one would reach the npm registry from a test.
    await using fixture = await gitdir({
      // `tag --dry-run` answers as shiprig does with nothing to tag.
      "fake-shiprig":
        '#!/bin/sh\ncase "$1" in packages) echo \'{"packages":[]}\' ;; tag) echo "0 tag(s), 0 already present" ;; esac\nexit 0\n',
      ".changeset/config.json": JSON.stringify({}),
      "package.json": JSON.stringify({
        name: "simple-project",
        version: "1.0.0",
      }),
      "package-lock.json": "",
    });
    const cwd = fixture.path;
    await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    vi.stubEnv("SHIPRIG_BIN", path.join(cwd, "fake-shiprig"));

    await expect(
      runPublish({
        github: createGithub(cwd),
        createGithubReleases: true,
        pushGitTags: true,
        cwd,
      }),
    ).rejects.toThrow("Failed to read changesets output at");
  });
});

describe("publish checks the package list first", () => {
  it("stops before publishing when the list is malformed", async () => {
    // A stand-in shiprig whose package list has a blank version: the run must
    // fail before the publish script runs, not after it has published.
    await using fixture = await gitdir({
      "fake-shiprig": `#!/bin/sh\ncase "$1" in packages) echo '${JSON.stringify(
        {
          packages: [
            {
              name: "pkg",
              version: " ",
              ecosystem: "npm",
              dir: ".",
              changelog: "CHANGELOG.md",
              private: false,
              ignored: false,
            },
          ],
        },
      )}' ;; esac\nexit 0\n`,
      ".changeset/config.json": JSON.stringify({}),
      "package.json": JSON.stringify({ name: "pkg", version: "1.0.0" }),
      "package-lock.json": "",
    });
    const cwd = fixture.path;
    await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    vi.stubEnv("SHIPRIG_BIN", path.join(cwd, "fake-shiprig"));

    await expect(
      runPublish({
        script: "touch published",
        github: createGithub(cwd),
        createGithubReleases: true,
        pushGitTags: true,
        cwd,
      }),
    ).rejects.toThrow("reported a package with no version");
    await expect(fs.access(path.join(cwd, "published"))).rejects.toThrow();
  });
});

describe("publish reads versions after the script", () => {
  it("reports the version a custom script published, not the one before it ran", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    // A script that bumps pkg-a and reports the tag for the new version.
    await fs.writeFile(
      path.join(cwd, "bump-and-tag.mjs"),
      `import fs from "node:fs";
const file = "packages/pkg-a/package.json";
const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
pkg.version = "9.9.9";
fs.writeFileSync(file, JSON.stringify(pkg));
fs.appendFileSync(process.env.CHANGESETS_OUTPUT, JSON.stringify({
  type: "git-tag",
  tag: "changesets-dev-simple-project-pkg-a@9.9.9",
  packageName: "changesets-dev-simple-project-pkg-a",
}) + "\\n");
`,
    );

    const result = await runPublish({
      script: "node bump-and-tag.mjs",
      github: createGithub(cwd),
      createGithubReleases: false,
      pushGitTags: false,
      cwd,
    });

    expect(result).toMatchObject({
      published: true,
      publishedPackages: [
        { name: "changesets-dev-simple-project-pkg-a", version: "9.9.9" },
      ],
    });
  });
});

describe("version", () => {
  it("creates simple PR", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);

    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));

    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));

    await writeChangesets(
      [
        {
          releases: [
            {
              name: "changesets-dev-simple-project-pkg-a",
              type: "minor",
            },
            {
              name: "changesets-dev-simple-project-pkg-b",
              type: "minor",
            },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
    });

    expect(mockedGithubMethods.pulls.create.mock.calls[0]).toMatchSnapshot();
  });

  it("keeps a title and commit message the user set, with the prerelease suffix", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    await fs.writeFile(
      path.join(cwd, ".changeset", "pre.json"),
      JSON.stringify({ mode: "pre", tag: "beta" }),
    );
    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));
    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
      prTitle: "Release it",
      commitMessage: "Ship it",
    });

    expect(mockedGithubMethods.pulls.create.mock.calls[0][0].title).toBe(
      "Release it (beta)",
    );
    expect(vi.mocked(commitChangesSinceBase).mock.calls[0][0].message).toBe(
      "Ship it (beta)",
    );
  });

  it("names the prerelease version in the default title, with no suffix", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    await fs.writeFile(
      path.join(cwd, ".changeset", "pre.json"),
      JSON.stringify({ mode: "pre", tag: "beta" }),
    );
    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));
    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    await runVersion({ github: createGithub(cwd), cwd });

    const title: string =
      mockedGithubMethods.pulls.create.mock.calls[0][0].title;
    expect(title).toMatch(/^chore: release 1\.1\.0-beta\.\d+$/);
    expect(vi.mocked(commitChangesSinceBase).mock.calls[0][0].message).toBe(
      title,
    );
  });

  it("leaves the version PR alone when the base has moved past the run's commit", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.git.getRef.mockImplementationOnce(() =>
      Promise.resolve({ data: { object: { sha: "a-newer-commit" } } }),
    );
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );
    const headBefore = (
      await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        nodeOptions: { cwd },
      })
    ).stdout.trim();

    const result = await runVersion({ github: createGithub(cwd), cwd });

    expect(result).toEqual({ skipped: "stale", pullRequestNumbers: [] });
    expect(mockedGithubMethods.git.getRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: "heads/some-branch" }),
    );
    expect(mockedGithubMethods.pulls.list).not.toHaveBeenCalled();
    expect(mockedGithubMethods.pulls.create).not.toHaveBeenCalled();
    expect(vi.mocked(commitChangesSinceBase)).not.toHaveBeenCalled();
    // Not even switched to the version branch.
    expect(
      (
        await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          nodeOptions: { cwd },
        })
      ).stdout.trim(),
    ).toBe(headBefore);
  });

  it("leaves the version PR alone when the base moves on while it versions", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));
    mockedGithubMethods.git.getRef
      .mockImplementationOnce(() =>
        Promise.resolve({ data: { object: { sha: github.context.sha } } }),
      )
      .mockImplementationOnce(() =>
        Promise.resolve({ data: { object: { sha: "a-newer-commit" } } }),
      );
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    const result = await runVersion({ github: createGithub(cwd), cwd });

    expect(result).toEqual({ skipped: "stale", pullRequestNumbers: [] });
    expect(mockedGithubMethods.git.getRef).toHaveBeenCalledTimes(2);
    expect(vi.mocked(commitChangesSinceBase)).not.toHaveBeenCalled();
    expect(mockedGithubMethods.pulls.create).not.toHaveBeenCalled();
  });

  it("checks the branch the run is on, not a different pr-base-branch", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));
    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    // The run is on some-branch (the mocked context.ref); the PR targets main.
    const result = await runVersion({
      github: createGithub(cwd),
      cwd,
      branch: "main",
    });

    expect(result.pullRequestNumber).toBe(123);
    expect(result.pullRequestNumbers).toEqual([123]);
    expect(mockedGithubMethods.git.getRef).toHaveBeenCalledTimes(2);
    for (const [args] of mockedGithubMethods.git.getRef.mock.calls) {
      expect(args).toMatchObject({ ref: "heads/some-branch" });
    }
  });

  it("leaves a version PR with the hold label alone", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list.mockImplementation(() => ({
      data: [{ number: 5, labels: [{ name: "release:hold" }] }],
    }));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    const result = await runVersion({ github: createGithub(cwd), cwd });

    expect(result).toEqual({
      pullRequestNumber: 5,
      pullRequestNumbers: [5],
      skipped: "held",
    });
    expect(vi.mocked(commitChangesSinceBase)).not.toHaveBeenCalled();
    expect(mockedGithubMethods.pulls.create).not.toHaveBeenCalled();
    expect(mockedGraphql).not.toHaveBeenCalled();
  });

  it("leaves the version PR alone when it's held while the script runs", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list
      .mockImplementationOnce(() => ({ data: [{ number: 5, labels: [] }] }))
      .mockImplementationOnce(() => ({
        data: [{ number: 5, labels: [{ name: "release:hold" }] }],
      }));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    const result = await runVersion({ github: createGithub(cwd), cwd });

    expect(result).toEqual({
      pullRequestNumber: 5,
      pullRequestNumbers: [5],
      skipped: "held",
    });
    expect(mockedGithubMethods.pulls.list).toHaveBeenCalledTimes(2);
    expect(vi.mocked(commitChangesSinceBase)).not.toHaveBeenCalled();
    expect(mockedGraphql).not.toHaveBeenCalled();
  });

  it("updates a version PR another run opened while the script ran", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list
      .mockImplementationOnce(() => ({ data: [] }))
      .mockImplementationOnce(() => ({ data: [{ number: 7, labels: [] }] }));
    mockedGraphql.mockImplementation(() => ({}));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    const result = await runVersion({ github: createGithub(cwd), cwd });

    expect(result.pullRequestNumber).toBe(7);
    expect(mockedGithubMethods.pulls.create).not.toHaveBeenCalled();
  });

  it("uses a hold label the user named, and ignores other labels", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list.mockImplementation(() => ({
      data: [{ number: 5, labels: [{ name: "release:hold" }] }],
    }));
    mockedGraphql.mockImplementation(() => ({}));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    // "release:hold" isn't the hold label here, so the PR is updated.
    const result = await runVersion({
      github: createGithub(cwd),
      cwd,
      holdLabel: "do-not-release",
    });

    expect(result.skipped).toBeUndefined();
    expect(vi.mocked(commitChangesSinceBase)).toHaveBeenCalled();
  });

  it('creates a draft PR when prDraft is "create"', async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);

    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));

    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));

    await writeChangesets(
      [
        {
          releases: [
            {
              name: "changesets-dev-simple-project-pkg-a",
              type: "minor",
            },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
      prDraft: "create",
    });

    expect(mockedGithubMethods.pulls.create.mock.calls[0]).toMatchSnapshot();
  });

  it("only includes bumped packages in the PR body", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);

    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));

    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));

    await writeChangesets(
      [
        {
          releases: [
            {
              name: "changesets-dev-simple-project-pkg-a",
              type: "minor",
            },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
    });

    expect(mockedGithubMethods.pulls.create.mock.calls[0]).toMatchSnapshot();
  });

  it("doesn't include ignored package that got a dependency update in the PR body", async () => {
    await using fixture = await createIgnoredPackageFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);

    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));

    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));

    await writeChangesets(
      [
        {
          releases: [
            {
              name: "changesets-dev-ignored-package-pkg-b",
              type: "minor",
            },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
    });

    expect(mockedGithubMethods.pulls.create.mock.calls[0]).toMatchSnapshot();
  });

  it("does not include changelog entries if full message exceeds size limit", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);

    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));

    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));

    await writeChangesets(
      [
        {
          releases: [
            {
              name: "changesets-dev-simple-project-pkg-a",
              type: "minor",
            },
          ],
          summary: `# Non manus superum

## Nec cornibus aequa numinis multo onerosior adde

Lorem markdownum undas consumpserat malas, nec est lupus; memorant gentisque ab
limine auctore. Eatque et promptu deficit, quam videtur aequa est **faciat**,
locus. Potentia deus habebat pia quam qui coniuge frater, tibi habent fertque
viribus. E et cognoscere arcus, lacus aut sic pro crimina fuit tum **auxilium**
dictis, qua, in.

In modo. Nomen illa membra.

> Corpora gratissima parens montibus tum coeperat qua remulus caelum Helenamque?
> Non poenae modulatur Amathunta in concita superi, procerum pariter rapto cornu
> munera. Perrhaebum parvo manus contingere, morari, spes per totiens ut
> dividite proculcat facit, visa.

Adspicit sequitur diffamatamque superi Phoebo qua quin lammina utque: per? Exit
decus aut hac inpia, seducta mirantia extremo. Vidi pedes vetus. Saturnius
fluminis divesque vulnere aquis parce lapsis rabie si visa fulmineis.
`,
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
      prBodyMaxCharacters: 1000,
    });

    expect(mockedGithubMethods.pulls.create.mock.calls[0]).toMatchSnapshot();
    expect(mockedGithubMethods.pulls.create.mock.calls[0][0].body).toMatch(
      /The changelog information of each package has been omitted from this message/,
    );
  });

  it("does not include any release information if a message with simplified release info exceeds size limit", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);

    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));

    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));

    await writeChangesets(
      [
        {
          releases: [
            {
              name: "changesets-dev-simple-project-pkg-a",
              type: "minor",
            },
          ],
          summary: `# Non manus superum

## Nec cornibus aequa numinis multo onerosior adde

Lorem markdownum undas consumpserat malas, nec est lupus; memorant gentisque ab
limine auctore. Eatque et promptu deficit, quam videtur aequa est **faciat**,
locus. Potentia deus habebat pia quam qui coniuge frater, tibi habent fertque
viribus. E et cognoscere arcus, lacus aut sic pro crimina fuit tum **auxilium**
dictis, qua, in.

In modo. Nomen illa membra.

> Corpora gratissima parens montibus tum coeperat qua remulus caelum Helenamque?
> Non poenae modulatur Amathunta in concita superi, procerum pariter rapto cornu
> munera. Perrhaebum parvo manus contingere, morari, spes per totiens ut
> dividite proculcat facit, visa.

Adspicit sequitur diffamatamque superi Phoebo qua quin lammina utque: per? Exit
decus aut hac inpia, seducta mirantia extremo. Vidi pedes vetus. Saturnius
fluminis divesque vulnere aquis parce lapsis rabie si visa fulmineis.
`,
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
      prBodyMaxCharacters: 500,
    });

    expect(mockedGithubMethods.pulls.create.mock.calls[0]).toMatchSnapshot();
    expect(mockedGithubMethods.pulls.create.mock.calls[0][0].body).toMatch(
      /All release information have been omitted from this message, as the content exceeds the size limit/,
    );
  });

  it('updates an existing PR via GraphQL without converting it to draft when prDraft is "create"', async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);

    mockedGithubMethods.pulls.list.mockImplementation(() => ({
      data: [{ number: 123, node_id: "PR_kwDOA" }],
    }));

    await writeChangesets(
      [
        {
          releases: [
            {
              name: "changesets-dev-simple-project-pkg-a",
              type: "minor",
            },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
      prDraft: "create",
    });

    expect(mockedGraphql.mock.calls[0]).toMatchSnapshot();
  });

  it('updates an existing PR via GraphQL and converts it to draft when prDraft is "always"', async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);

    mockedGithubMethods.pulls.list.mockImplementation(() => ({
      data: [{ number: 123, node_id: "PR_kwDOA" }],
    }));

    await writeChangesets(
      [
        {
          releases: [
            {
              name: "changesets-dev-simple-project-pkg-a",
              type: "minor",
            },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    await runVersion({
      github: createGithub(cwd),
      cwd,
      prDraft: "always",
    });

    expect(mockedGraphql.mock.calls[0]).toMatchSnapshot();
  });
});

// The point of shiprig-action: one version PR and one set of releases across
// every ecosystem shiprig discovers, not just npm.
function createPolyglotFixture() {
  return gitdir({
    ".changeset/config.json": JSON.stringify({}),
    "package.json": JSON.stringify({
      name: "polyglot",
      private: true,
      workspaces: ["packages/*"],
    }),
    "package-lock.json": "",
    "packages/pkg-a/package.json": JSON.stringify({
      name: "pkg-a",
      version: "1.0.0",
    }),
    "packages/pkg-a/CHANGELOG.md":
      "# pkg-a\n\n## 1.0.0\n\n### Major Changes\n\n- Node first release\n",
    "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n',
    "crates/crate-b/Cargo.toml":
      '[package]\nname = "crate-b"\nversion = "0.3.0"\nedition = "2021"\n',
    "crates/crate-b/src/main.rs": "fn main() {}\n",
    "crates/crate-b/CHANGELOG.md":
      "# crate-b\n\n## 0.3.0\n\n### Minor Changes\n\n- Rust first release\n",
  });
}

describe("polyglot", () => {
  it("opens one version PR for releases in every ecosystem", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));
    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 7 },
    }));
    await writeChangesets(
      [
        {
          releases: [
            { name: "pkg-a", type: "minor" },
            { name: "crate-b", type: "patch" },
          ],
          summary: "A polyglot change",
        },
      ],
      cwd,
    );

    const result = await runVersion({ github: createGithub(cwd), cwd });

    expect(result.pullRequestNumber).toBe(7);
    expect(result.pullRequestNumbers).toEqual([7]);
    // Two packages at different versions: each named, in the title and the
    // commit alike.
    const title = "chore: release crate-b@0.3.1, pkg-a@1.1.0";
    expect(mockedGithubMethods.pulls.create.mock.calls[0][0].title).toBe(title);
    expect(vi.mocked(commitChangesSinceBase).mock.calls[0][0].message).toBe(
      title,
    );
    const body: string = mockedGithubMethods.pulls.create.mock.calls[0][0].body;
    expect(body).toContain("## pkg-a@1.1.0");
    expect(body).toContain("## crate-b@0.3.1");
    expect(body.match(/A polyglot change/g)).toHaveLength(2);
    // shiprig stamped the crate's own manifest.
    expect(
      await fs.readFile(path.join(cwd, "crates/crate-b/Cargo.toml"), "utf8"),
    ).toContain('version = "0.3.1"');
  });

  it("creates a GitHub release for every tag shiprig reports, whatever its ecosystem", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    const real = process.env.SHIPRIG_BIN;
    // The action's own per-package releases, which it makes with a shiprig
    // older than 1.27.0; `shiprig forge-release` is covered in github.test.ts.
    await wrapShiprig(cwd, { version: "1.26.0" });

    // `shiprig tag` writes the same CHANGESETS_OUTPUT events `shiprig
    // publish` does, without reaching a registry.
    const result = await runPublish({
      script: `${real} tag`,
      github: createGithub(cwd),
      createGithubReleases: true,
      pushGitTags: false,
      cwd,
    });

    expect(result).toEqual({
      published: true,
      publishedPackages: expect.arrayContaining([
        { name: "pkg-a", version: "1.0.0" },
        { name: "crate-b", version: "0.3.0" },
      ]),
      released: expect.arrayContaining([
        { name: "pkg-a", version: "1.0.0", tag: "pkg-a@1.0.0" },
        { name: "crate-b", version: "0.3.0", tag: "crate-b@0.3.0" },
      ]),
      exitCode: 0,
    });
    const releases = mockedGithubMethods.repos.createRelease.mock.calls.map(
      ([arg]) => [arg.tag_name, arg.body.trim()],
    );
    expect(releases).toEqual(
      expect.arrayContaining([
        ["pkg-a@1.0.0", "### Major Changes\n\n- Node first release"],
        ["crate-b@0.3.0", "### Minor Changes\n\n- Rust first release"],
      ]),
    );
  });
});

describe("publish from a pack directory", () => {
  // Directories made beside the fixture (inside it, discovery would see the
  // staged package.json as a second pkg-a), removed after each test.
  const made: string[] = [];
  afterEach(async () => {
    for (const dir of made.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function packDir(cwd: string, plan: unknown[]) {
    const dir = path.join(cwd, "..", `pack-${path.basename(cwd)}`);
    made.push(dir);
    await fs.mkdir(path.join(dir, "packages"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "publish-plan.json"),
      JSON.stringify({ version: 1, plan }),
    );
    return dir;
  }

  // An empty pack plan publishes nothing and reaches no registry; the tags
  // still go out, as shiprig publish tags the release either way.
  it("runs shiprig publish --from-pack-dir", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    const result = await runPublish({
      fromPackDir: await packDir(cwd, []),
      github: createGithub(cwd),
      createGithubReleases: false,
      pushGitTags: false,
      cwd,
    });
    expect(result).toMatchObject({
      published: true,
      publishedPackages: expect.arrayContaining([
        { name: "pkg-a", version: "1.0.0" },
      ]),
      exitCode: 0,
    });
  });

  // A file that no longer matches what pack recorded: shiprig refuses before
  // pushing, which it only does when it was given the pack directory.
  // pack recorded the tarball's sha256; the file changed afterwards. shiprig
  // refuses before pushing anything, which it only does when it was handed
  // the pack directory.
  it("fails when a packed file was changed", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    // A real npm tarball, recorded as pack would record it.
    const staging = path.join(cwd, "..", `stage-${path.basename(cwd)}`);
    made.push(staging);
    await fs.mkdir(path.join(staging, "package"), { recursive: true });
    await fs.writeFile(
      path.join(staging, "package", "package.json"),
      JSON.stringify({ name: "pkg-a", version: "1.0.0" }),
    );
    const tarball = path.join(staging, "pkg-a-1.0.0.tgz");
    await exec("tar", ["-czf", tarball, "-C", staging, "package"], {
      throwOnError: true,
    });
    const original = await fs.readFile(tarball);
    const integrity = `sha256-${createHash("sha256").update(original).digest("base64")}`;
    const dir = await packDir(cwd, [
      [
        {
          kind: "publish",
          name: "pkg-a",
          version: "1.0.0",
          tarball: { path: "packages/pkg-a-1.0.0.tgz", integrity },
        },
      ],
    ]);
    // The packed file, changed after pack recorded it.
    await fs.writeFile(
      path.join(dir, "packages", "pkg-a-1.0.0.tgz"),
      Buffer.concat([original, Buffer.from("tampered")]),
    );

    // shiprig's output goes through @actions/exec to the process streams.
    let output = "";
    const capture = (chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture);
    let result;
    try {
      result = await runPublish({
        fromPackDir: dir,
        github: createGithub(cwd),
        createGithubReleases: false,
        pushGitTags: false,
        cwd,
      });
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(result.exitCode).not.toBe(0);
    expect(result.published).toBe(false);
    expect(output).toContain("doesn't match the integrity pack recorded");
  });
});

describe("publish comments on the released pull requests", () => {
  it.each([true, false])(
    "looks at the release commit only when commentReleasedPrs is %s",
    async (commentReleasedPrs) => {
      await using fixture = await createPolyglotFixture();
      const cwd = fixture.path;
      await updateGithubContext(cwd);
      vi.stubEnv("RUNNER_TEMP", cwd);

      await runPublish({
        script: `${process.env.SHIPRIG_BIN} tag`,
        github: createGithub(cwd),
        createGithubReleases: false,
        pushGitTags: true,
        commentReleasedPrs,
        cwd,
      });

      if (commentReleasedPrs) {
        expect(mockedGithubMethods.repos.getCommit).toHaveBeenCalledWith(
          expect.objectContaining({ ref: github.context.sha }),
        );
        // That commit consumed no changesets, so the release commit is looked
        // for in each changelog's history, by its path in the repository.
        expect(
          mockedGithubMethods.repos.listCommits.mock.calls.map(
            ([arg]) => arg.path,
          ),
        ).toEqual(
          expect.arrayContaining([
            "packages/pkg-a/CHANGELOG.md",
            "crates/crate-b/CHANGELOG.md",
          ]),
        );
      } else {
        expect(mockedGithubMethods.repos.getCommit).not.toHaveBeenCalled();
      }
    },
  );
});

describe("publish credits from the changelog (a release from commits)", () => {
  // pkg-a's changelog links #31, under 1.0.0 or under an older heading.
  it.each([
    ["1.0.0", [31]],
    ["0.9.0", []],
  ])(
    "credits a linked PR only under the released version's heading (%s)",
    async (heading, credited) => {
      await using fixture = await createPolyglotFixture();
      const cwd = fixture.path;
      await fs.writeFile(
        path.join(cwd, "packages/pkg-a/CHANGELOG.md"),
        `# pkg-a\n\n## ${heading}\n\n### Major Changes\n\n- [#31](https://github.com/changesets/action/pull/31) Node first release\n`,
      );
      await updateGithubContext(cwd);
      vi.stubEnv("RUNNER_TEMP", cwd);

      await runPublish({
        script: `${process.env.SHIPRIG_BIN} tag`,
        github: createGithub(cwd),
        createGithubReleases: false,
        pushGitTags: true,
        commentReleasedPrs: true,
        cwd,
      });

      expect(
        mockedGithubMethods.issues.createComment.mock.calls.map(
          ([arg]) => arg.issue_number,
        ),
      ).toEqual(credited);
    },
  );
});

// A shiprig that reports `version` and answers `forge-release` with
// forge-release.json (exiting with forge-release.exit, else 0), logging each
// forge-release call and its GH_TOKEN to calls.log (`forge-release --help`
// exits with forge-release-help.exit, else 0), and `config show` with
// config-show.json when there is one; every other command goes to
// `delegate`, the real shiprig unless a test says otherwise. Each call's
// command and GIT_CONFIG_* environment goes to env.log.
async function wrapShiprig(
  cwd: string,
  {
    version = "1.27.0",
    delegate = process.env.SHIPRIG_BIN!,
  }: { version?: string; delegate?: string } = {},
) {
  const bin = path.join(cwd, "wrapped-shiprig");
  await fs.writeFile(
    bin,
    `#!/bin/sh
dir="$(dirname "$0")"
echo "$1 $(env | grep '^GIT_CONFIG_' | sort | tr '\n' ' ')" >> "$dir/env.log"
case "$1" in
--version) echo "${version}" ;;
forge-release)
  if [ "$2" = "--help" ]; then exit "$(cat "$dir/forge-release-help.exit" 2>/dev/null || echo 0)"; fi
  echo "$* GH_TOKEN=$GH_TOKEN" >> "$dir/calls.log"
  echo "forge-release: working" >&2
  cat "$dir/forge-release.json"
  exit "$(cat "$dir/forge-release.exit" 2>/dev/null || echo 0)" ;;
config) if [ -f "$dir/config-show.json" ]; then cat "$dir/config-show.json"; else exec "${delegate}" "$@"; fi ;;
*) exec "${delegate}" "$@" ;;
esac
`,
  );
  await fs.chmod(bin, 0o755);
  vi.stubEnv("SHIPRIG_BIN", bin);
}

function forgeReleaseAnswer(
  cwd: string,
  answer: { releases: object[]; message?: string },
  exitCode = 0,
) {
  return Promise.all([
    fs.writeFile(
      path.join(cwd, "forge-release.json"),
      JSON.stringify({ mode: "per-package", dryRun: false, ...answer }),
    ),
    fs.writeFile(path.join(cwd, "forge-release.exit"), String(exitCode)),
  ]);
}

describe("publish makes the GitHub releases with shiprig forge-release", () => {
  const pkgA = {
    tag: "pkg-a@1.0.0",
    name: "pkg-a@1.0.0",
    packages: ["pkg-a"],
    action: "created",
    url: "https://github.com/changesets/action/releases/tag/pkg-a%401.0.0",
    latest: false,
    prerelease: false,
  };
  const crateB = {
    tag: "crate-b@0.3.0",
    name: "crate-b@0.3.0",
    packages: ["crate-b"],
    action: "exists",
    url: "https://github.com/changesets/action/releases/tag/crate-b%400.3.0",
    latest: false,
    prerelease: false,
  };

  // The real `shiprig tag` writes the tag events `shiprig publish` would.
  async function publish(
    cwd: string,
    options: Partial<Parameters<typeof runPublish>[0]> = {},
    delegate?: string,
  ) {
    const github = createGithub(cwd);
    const pushTag = vi
      .spyOn(github, "pushTag")
      .mockImplementation((tag) =>
        fs.appendFile(path.join(cwd, "calls.log"), `pushTag ${tag}\n`),
      );
    const real = process.env.SHIPRIG_BIN;
    await wrapShiprig(cwd, { delegate });
    const run = runPublish({
      script: `${real} tag`,
      github,
      createGithubReleases: true,
      pushGitTags: true,
      cwd,
      ...options,
    });
    return { run, pushTag };
  }

  async function calls(cwd: string) {
    return fs.readFile(path.join(cwd, "calls.log"), "utf8").catch(() => "");
  }

  // Each shiprig call the wrapper saw, with its GIT_CONFIG_* environment.
  async function envLog(cwd: string) {
    return (await fs.readFile(path.join(cwd, "env.log"), "utf8"))
      .trim()
      .split("\n");
  }

  // The header `git push` sends with the action's token (GitHub.gitPushEnv).
  const basic = Buffer.from("x-access-token:@@GITHUB_TOKEN").toString("base64");

  it("gives forge-release, and no other shiprig call, the token for its tag push", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    await forgeReleaseAnswer(cwd, { releases: [pkgA, crateB] });
    const setSecret = vi.spyOn(core, "setSecret");

    const { run } = await publish(cwd);
    await run;

    const log = await envLog(cwd);
    const forge = log.filter((line) => line.startsWith("forge-release "));
    expect(forge).toHaveLength(1);
    // Checkout's own header is reset, then the token's is the only one.
    expect(forge[0]).toContain(
      "GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_KEY_1=http.https://github.com/.extraheader",
    );
    expect(forge[0]).toContain("GIT_CONFIG_VALUE_0= ");
    expect(forge[0]).toContain(
      `GIT_CONFIG_VALUE_1=AUTHORIZATION: basic ${basic}`,
    );
    const others = log.filter((line) => !line.startsWith("forge-release "));
    expect(others.length).toBeGreaterThan(0);
    for (const line of others) expect(line).not.toContain("extraheader");
    expect(setSecret).toHaveBeenCalledWith(basic);
  });

  it("pushes the tags, then logs each release it reports, keeping the outputs", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    await forgeReleaseAnswer(cwd, { releases: [pkgA, crateB] });
    const info = vi.spyOn(core, "info");

    const { run } = await publish(cwd);

    expect(await run).toEqual({
      published: true,
      publishedPackages: expect.arrayContaining([
        { name: "pkg-a", version: "1.0.0" },
        { name: "crate-b", version: "0.3.0" },
      ]),
      released: expect.arrayContaining([
        { name: "pkg-a", version: "1.0.0", tag: "pkg-a@1.0.0" },
        { name: "crate-b", version: "0.3.0", tag: "crate-b@0.3.0" },
      ]),
      exitCode: 0,
    });
    expect(mockedGithubMethods.repos.createRelease).not.toHaveBeenCalled();
    // Both tags are on GitHub before forge-release reads the tags at HEAD,
    // and it gets the action's token.
    const log = (await calls(cwd)).trim().split("\n");
    expect(log.slice(0, 2).sort()).toEqual([
      "pushTag crate-b@0.3.0",
      "pushTag pkg-a@1.0.0",
    ]);
    expect(log.slice(2)).toEqual([
      "forge-release --json GH_TOKEN=@@GITHUB_TOKEN",
    ]);
    expect(info).toHaveBeenCalledWith(
      `Created the GitHub release pkg-a@1.0.0 for pkg-a: ${pkgA.url}`,
    );
    expect(info).toHaveBeenCalledWith(
      `Already there: the GitHub release crate-b@0.3.0 for crate-b: ${crateB.url}`,
    );
    expect(core.warning).not.toHaveBeenCalled();
  });

  it('links "released in" comments to the combined release', async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await fs.writeFile(
      path.join(cwd, "packages/pkg-a/CHANGELOG.md"),
      "# pkg-a\n\n## 1.0.0\n\n### Major Changes\n\n- [#31](https://github.com/changesets/action/pull/31) Node first release\n",
    );
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    await forgeReleaseAnswer(cwd, {
      releases: [
        {
          tag: "v2.0.0",
          name: "Acme 2.0.0",
          packages: ["crate-b", "pkg-a"],
          action: "created",
          url: "https://github.com/changesets/action/releases/tag/v2.0.0",
          latest: true,
          prerelease: false,
        },
      ],
    });
    const info = vi.spyOn(core, "info");

    const { run } = await publish(cwd, { commentReleasedPrs: true });
    await run;

    expect(info).toHaveBeenCalledWith(
      "Created the GitHub release v2.0.0 for crate-b, pkg-a (latest): https://github.com/changesets/action/releases/tag/v2.0.0",
    );
    const comments = mockedGithubMethods.issues.createComment.mock.calls;
    expect(comments.map(([arg]) => arg.issue_number)).toEqual([31]);
    expect(JSON.stringify(comments[0][0])).toContain("/releases/tag/v2.0.0");
    expect(JSON.stringify(comments[0][0])).not.toContain("/releases/tag/pkg-a");
  });

  it("fails the step with shiprig's message, logging what it made first", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    await forgeReleaseAnswer(
      cwd,
      {
        releases: [pkgA],
        message: "release crate-b@0.3.0 failed: HTTP 403",
      },
      1,
    );
    const info = vi.spyOn(core, "info");

    const { run } = await publish(cwd, { commentReleasedPrs: true });

    await expect(run).rejects.toThrow(
      "`shiprig forge-release` failed (exit code 1): release crate-b@0.3.0 failed: HTTP 403",
    );
    expect(info).toHaveBeenCalledWith(
      `Created the GitHub release pkg-a@1.0.0 for pkg-a: ${pkgA.url}`,
    );
    expect(mockedGithubMethods.repos.createRelease).not.toHaveBeenCalled();
    expect(mockedGithubMethods.repos.getCommit).not.toHaveBeenCalled();
  });

  it("fails the step when it prints no JSON", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    await fs.writeFile(path.join(cwd, "forge-release.json"), "not json");

    const { run } = await publish(cwd);

    await expect(run).rejects.toThrow(
      "`shiprig forge-release` failed: forge-release: working",
    );
  });

  it("creates the releases itself, with a warning, on an older shiprig", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    const github = createGithub(cwd);
    vi.spyOn(github, "pushTag").mockResolvedValue();
    const real = process.env.SHIPRIG_BIN;
    await wrapShiprig(cwd, { version: "1.26.0" });

    const result = await runPublish({
      script: `${real} tag`,
      github,
      createGithubReleases: true,
      pushGitTags: true,
      cwd,
    });

    expect(result.published).toBe(true);
    expect(await calls(cwd)).not.toContain("forge-release");
    expect(
      mockedGithubMethods.repos.createRelease.mock.calls
        .map(([arg]) => arg.tag_name)
        .sort(),
    ).toEqual(["crate-b@0.3.0", "pkg-a@1.0.0"]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        "shiprig 1.27.0 or later makes the GitHub releases with `shiprig forge-release`",
      ),
    );
  });

  it.each(["generate", "skip"] as const)(
    "keeps the action's own per-package releases with release-notes-fallback: %s",
    async (releaseNotesFallback) => {
      await using fixture = await createPolyglotFixture();
      const cwd = fixture.path;
      // pkg-a has no entry for 1.0.0; crate-b keeps its notes.
      await fs.writeFile(
        path.join(cwd, "packages/pkg-a/CHANGELOG.md"),
        "# pkg-a\n\n## 0.9.0\n\n- Older\n",
      );
      await updateGithubContext(cwd);
      vi.stubEnv("RUNNER_TEMP", cwd);
      const info = vi.spyOn(core, "info");

      const { run } = await publish(cwd, { releaseNotesFallback });

      expect((await run).published).toBe(true);
      expect(await calls(cwd)).not.toContain("forge-release");
      const created = mockedGithubMethods.repos.createRelease.mock.calls.map(
        ([arg]) => arg,
      );
      if (releaseNotesFallback === "generate") {
        expect(created.find((c) => c.tag_name === "pkg-a@1.0.0")).toMatchObject(
          { generate_release_notes: true },
        );
      }
      expect(created.map((c) => c.tag_name).sort()).toEqual(
        releaseNotesFallback === "generate"
          ? ["crate-b@0.3.0", "pkg-a@1.0.0"]
          : ["crate-b@0.3.0"],
      );
      expect(info).toHaveBeenCalledWith(
        `release-notes-fallback: ${releaseNotesFallback}: the action creates one GitHub release per tag itself; \`shiprig forge-release\` is used only with release-notes-fallback: error (the default).`,
      );
      expect(core.warning).not.toHaveBeenCalledWith(
        expect.stringContaining("Upgrade shiprig"),
      );
    },
  );

  it("fails before publishing on a combined release with release-notes-fallback: generate", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    await fs.writeFile(
      path.join(cwd, "config-show.json"),
      JSON.stringify({
        forgeRelease: { mode: "combined", tag: "v${version}" },
      }),
    );

    const { run, pushTag } = await publish(cwd, {
      script: `touch published && ${process.env.SHIPRIG_BIN} tag`,
      releaseNotesFallback: "generate",
    });

    await expect(run).rejects.toThrow(
      /combined.*needs release-notes-fallback: error.*Nothing was published/,
    );
    await expect(fs.access(path.join(cwd, "published"))).rejects.toThrow();
    const tags = await exec("git", ["tag", "--list"], { nodeOptions: { cwd } });
    expect(tags.stdout.trim()).toBe("");
    expect(pushTag).not.toHaveBeenCalled();
    expect(mockedGithubMethods.repos.createRelease).not.toHaveBeenCalled();
  });

  it.each([
    ["has", 0, true],
    ["lacks", 1, false],
  ])(
    "asks a source build whether it %s forge-release",
    async (_, helpExit, used) => {
      await using fixture = await createPolyglotFixture();
      const cwd = fixture.path;
      await updateGithubContext(cwd);
      vi.stubEnv("RUNNER_TEMP", cwd);
      await forgeReleaseAnswer(cwd, { releases: [pkgA, crateB] });
      await fs.writeFile(
        path.join(cwd, "forge-release-help.exit"),
        String(helpExit),
      );
      const github = createGithub(cwd);
      vi.spyOn(github, "pushTag").mockResolvedValue();
      const real = process.env.SHIPRIG_BIN;
      await wrapShiprig(cwd, { version: "source build (abc1234)" });

      const result = await runPublish({
        script: `${real} tag`,
        github,
        createGithubReleases: true,
        pushGitTags: true,
        cwd,
      });

      expect(result.published).toBe(true);
      expect((await calls(cwd)).includes("forge-release --json")).toBe(used);
      expect(mockedGithubMethods.repos.createRelease).toHaveBeenCalledTimes(
        used ? 0 : 2,
      );
    },
  );

  it("previews with forge-release --dry-run in a dry run", async () => {
    await using fixture = await dryRunFixture();
    const cwd = fixture.path;
    await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    await forgeReleaseAnswer(cwd, {
      releases: [
        {
          tag: "pkg@1.0.0",
          name: "pkg@1.0.0",
          packages: ["pkg"],
          action: "would-create",
          latest: false,
          prerelease: false,
        },
      ],
    });
    const info = vi.spyOn(core, "info");

    const { run, pushTag } = await publish(
      cwd,
      { dryRun: true },
      path.join(cwd, "fake-shiprig"),
    );

    expect(await run).toEqual({
      published: false,
      exitCode: 0,
      wouldRelease: [
        { name: "pkg", version: "1.0.0", tag: "pkg@1.0.0", release: true },
      ],
    });
    const log = await calls(cwd);
    expect(log).toContain(
      "forge-release --json --dry-run GH_TOKEN=@@GITHUB_TOKEN",
    );
    expect(log).not.toMatch(/^forge-release --json GH/m);
    // Its lookup of the combined tag on origin needs the token in a private
    // repo; it pushes nothing (pushTag isn't called, and the real binary's
    // dry run is held to that in github.test.ts).
    const shiprigEnv = await envLog(cwd);
    expect(
      shiprigEnv.filter((line) => line.startsWith("forge-release ")),
    ).toEqual([expect.stringContaining(`AUTHORIZATION: basic ${basic}`)]);
    for (const line of shiprigEnv.filter(
      (l) => !l.startsWith("forge-release "),
    )) {
      expect(line).not.toContain("extraheader");
    }
    expect(info).toHaveBeenCalledWith(
      "Dry run: `shiprig forge-release` would create the GitHub release pkg@1.0.0 for pkg",
    );
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining(
        "would be released; the action would push the tag pkg@1.0.0 and make its GitHub release with `shiprig forge-release`",
      ),
    );
    expect(pushTag).not.toHaveBeenCalled();
    expect(mockedGithubMethods.repos.createRelease).not.toHaveBeenCalled();
  });
});

describe("publish a tag several packages share", () => {
  // Four packages in lockstep at 1.0.0 under one `v1.0.0` tag, and pkg-e at
  // 2.0.0, alone on `v2.0.0`; each credits #31. `shiprig tag --dry-run`
  // prints v1.0.0 once, which the changelog check maps to all four.
  const names = ["pkg-a", "pkg-b", "pkg-c", "pkg-d"];
  const versions: Record<string, string> = {
    ...Object.fromEntries(names.map((name) => [name, "1.0.0"])),
    "pkg-e": "2.0.0",
  };
  const entry = (name: string) =>
    `### Patch Changes\n\n- [#31](https://github.com/changesets/action/pull/31) ${name} in lockstep`;
  function lockstepFixture() {
    return gitdir({
      ".changeset/config.json": JSON.stringify({ tagTemplate: "v${version}" }),
      "package.json": JSON.stringify({
        name: "lockstep",
        private: true,
        workspaces: ["packages/*"],
      }),
      "package-lock.json": "",
      // Appends the events in events.json to CHANGESETS_OUTPUT, as `shiprig
      // publish` would: whatever shiprig the test runs, the events are these.
      "emit-tags.mjs": `import fs from "node:fs";
for (const [tag, packageName] of JSON.parse(fs.readFileSync("events.json", "utf8"))) {
  fs.appendFileSync(process.env.CHANGESETS_OUTPUT, JSON.stringify({ type: "git-tag", tag, packageName }) + "\\n");
}
`,
      ...Object.fromEntries(
        Object.entries(versions).flatMap(([name, version]) => [
          [`packages/${name}/package.json`, JSON.stringify({ name, version })],
          [
            `packages/${name}/CHANGELOG.md`,
            `# ${name}\n\n## ${version}\n\n${entry(name)}\n`,
          ],
        ]),
      ),
    });
  }

  // Runs a publish whose script reports `events` ([tag, packageName] each),
  // with forge-release (shiprig 1.27.0) or without it (1.26.0: the action's
  // own releases). Each pushTag is recorded, and a tag pushed twice fails as
  // GitHub would.
  async function publish(
    cwd: string,
    events: [string, string][],
    {
      forgeRelease = false,
      ...options
    }: Partial<Parameters<typeof runPublish>[0]> & {
      forgeRelease?: boolean;
    } = {},
  ) {
    await fs.writeFile(path.join(cwd, "events.json"), JSON.stringify(events));
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    const github = createGithub(cwd);
    const pushed = new Set<string>();
    const pushTag = vi
      .spyOn(github, "pushTag")
      .mockImplementation(async (tag) => {
        if (pushed.has(tag))
          throw new Error(`${tag}: Reference already exists`);
        pushed.add(tag);
      });
    await wrapShiprig(cwd, { version: forgeRelease ? "1.27.0" : "1.26.0" });
    const result = await runPublish({
      script: "node emit-tags.mjs",
      github,
      createGithubReleases: true,
      pushGitTags: true,
      commentReleasedPrs: true,
      cwd,
      ...options,
    });
    return {
      result,
      pushed: pushTag.mock.calls.map(([tag]) => tag).sort(),
      releases: mockedGithubMethods.repos.createRelease.mock.calls.map(
        ([arg]) => arg,
      ),
      comments: mockedGithubMethods.issues.createComment.mock.calls.map(
        ([arg]) => arg as { issue_number: number; body: string },
      ),
    };
  }

  const sharedEvents = names.map((name): [string, string] => ["v1.0.0", name]);

  // The released in comment on #31, which every package credits.
  function expectCommentNaming(
    comments: { issue_number: number; body: string }[],
    released: [string, string][],
  ) {
    expect(comments.map((c) => c.issue_number)).toEqual([31]);
    for (const [name, tag] of released) {
      expect(comments[0].body).toContain(
        `[\`${name}@${versions[name]}\`](https://github.com/changesets/action/releases/tag/${tag})`,
      );
    }
  }

  it("pushes a tag four packages share once, with forge-release, and releases all four", async () => {
    await using fixture = await lockstepFixture();
    const cwd = fixture.path;
    await forgeReleaseAnswer(cwd, {
      releases: [
        {
          tag: "v1.0.0",
          name: "v1.0.0",
          packages: names,
          action: "created",
          url: "https://github.com/changesets/action/releases/tag/v1.0.0",
          latest: true,
          prerelease: false,
        },
      ],
    });

    const { result, pushed, releases, comments } = await publish(
      cwd,
      sharedEvents,
      { forgeRelease: true },
    );

    expect(pushed).toEqual(["v1.0.0"]);
    expect(releases).toEqual([]);
    expect(result).toEqual({
      published: true,
      publishedPackages: names.map((name) => ({ name, version: "1.0.0" })),
      released: names.map((name) => ({
        name,
        version: "1.0.0",
        tag: "v1.0.0",
      })),
      exitCode: 0,
    });
    expectCommentNaming(
      comments,
      names.map((name) => [name, "v1.0.0"]),
    );
  });

  it("creates one release for a tag four packages share, with a section for each", async () => {
    await using fixture = await lockstepFixture();
    const cwd = fixture.path;

    // Reported out of order: the notes go by name.
    const { result, pushed, releases, comments } = await publish(
      cwd,
      [...sharedEvents].reverse(),
    );

    expect(pushed).toEqual(["v1.0.0"]);
    expect(releases).toHaveLength(1);
    expect(releases[0]).toMatchInlineSnapshot(`
      {
        "body": "## pkg-a@1.0.0

      ### Patch Changes

      - [#31](https://github.com/changesets/action/pull/31) pkg-a in lockstep

      ## pkg-b@1.0.0

      ### Patch Changes

      - [#31](https://github.com/changesets/action/pull/31) pkg-b in lockstep

      ## pkg-c@1.0.0

      ### Patch Changes

      - [#31](https://github.com/changesets/action/pull/31) pkg-c in lockstep

      ## pkg-d@1.0.0

      ### Patch Changes

      - [#31](https://github.com/changesets/action/pull/31) pkg-d in lockstep",
        "name": "v1.0.0",
        "owner": "changesets",
        "prerelease": false,
        "repo": "action",
        "tag_name": "v1.0.0",
      }
    `);
    expect(result).toMatchObject({
      published: true,
      publishedPackages: expect.arrayContaining(
        names.map((name) => ({ name, version: "1.0.0" })),
      ),
      released: expect.arrayContaining(
        names.map((name) => ({ name, version: "1.0.0", tag: "v1.0.0" })),
      ),
    });
    expect(
      (result as { publishedPackages: unknown[] }).publishedPackages,
    ).toHaveLength(4);
    expectCommentNaming(
      comments,
      names.map((name) => [name, "v1.0.0"]),
    );
  });

  it("pushes and releases each tag once when shared and per-package tags mix", async () => {
    await using fixture = await lockstepFixture();
    const cwd = fixture.path;

    const { result, pushed, releases, comments } = await publish(cwd, [
      ["v1.0.0", "pkg-a"],
      ["v2.0.0", "pkg-e"],
      ["v1.0.0", "pkg-b"],
      ["v1.0.0", "pkg-c"],
      ["v1.0.0", "pkg-d"],
    ]);

    expect(pushed).toEqual(["v1.0.0", "v2.0.0"]);
    const byTag = new Map(releases.map((r) => [r.tag_name, r.body]));
    expect([...byTag.keys()].sort()).toEqual(["v1.0.0", "v2.0.0"]);
    expect(byTag.get("v1.0.0")).toBe(
      names.map((name) => `## ${name}@1.0.0\n\n${entry(name)}`).join("\n\n"),
    );
    // A tag of its own keeps its package's entry as the notes.
    expect(byTag.get("v2.0.0")).toBe(entry("pkg-e"));
    expect(result).toMatchObject({
      released: expect.arrayContaining([
        ...names.map((name) => ({ name, version: "1.0.0", tag: "v1.0.0" })),
        { name: "pkg-e", version: "2.0.0", tag: "v2.0.0" },
      ]),
    });
    expectCommentNaming(comments, [
      ...names.map((name): [string, string] => [name, "v1.0.0"]),
      ["pkg-e", "v2.0.0"],
    ]);
  });

  it("stops before publishing when a package of a shared tag has no entry", async () => {
    await using fixture = await lockstepFixture();
    const cwd = fixture.path;
    await fs.writeFile(
      path.join(cwd, "packages/pkg-b/CHANGELOG.md"),
      "# pkg-b\n\n## 0.9.0\n\n- Older\n",
    );

    // The check covers every package behind v1.0.0, so the default `error`
    // stops the run before the script reports any tag.
    await expect(publish(cwd, sharedEvents)).rejects.toThrow(
      /No changelog entry for the version about to be released: pkg-b@1\.0\.0 \(packages\/pkg-b\/CHANGELOG\.md\)\. Nothing was published/,
    );
    expect(mockedGithubMethods.repos.createRelease).not.toHaveBeenCalled();
  });

  it("releases a shared tag as before when shiprig reports only its first package", async () => {
    await using fixture = await lockstepFixture();
    const cwd = fixture.path;

    const { result, pushed, releases, comments } = await publish(cwd, [
      ["v1.0.0", "pkg-a"],
    ]);

    expect(pushed).toEqual(["v1.0.0"]);
    expect(releases).toEqual([
      expect.objectContaining({ tag_name: "v1.0.0", body: entry("pkg-a") }),
    ]);
    expect(result).toMatchObject({
      publishedPackages: [{ name: "pkg-a", version: "1.0.0" }],
      released: [{ name: "pkg-a", version: "1.0.0", tag: "v1.0.0" }],
    });
    expectCommentNaming(comments, [["pkg-a", "v1.0.0"]]);
  });

  it.each(["generate", "skip"] as const)(
    "applies release-notes-fallback: %s to the package of a shared tag with no entry",
    async (releaseNotesFallback) => {
      await using fixture = await lockstepFixture();
      const cwd = fixture.path;
      await fs.writeFile(
        path.join(cwd, "packages/pkg-b/CHANGELOG.md"),
        "# pkg-b\n\n## 0.9.0\n\n- Older\n",
      );

      const { result, pushed, releases } = await publish(cwd, sharedEvents, {
        releaseNotesFallback,
        commentReleasedPrs: false,
      });

      expect(pushed).toEqual(["v1.0.0"]);
      expect(releases).toHaveLength(1);
      const others = ["pkg-c", "pkg-d"]
        .map((name) => `## ${name}@1.0.0\n\n${entry(name)}`)
        .join("\n\n");
      expect(releases[0]).toMatchObject(
        releaseNotesFallback === "generate"
          ? {
              tag_name: "v1.0.0",
              generate_release_notes: true,
              body: `## pkg-a@1.0.0\n\n${entry("pkg-a")}\n\n## pkg-b@1.0.0\n\n${others}`,
            }
          : {
              tag_name: "v1.0.0",
              body: `## pkg-a@1.0.0\n\n${entry("pkg-a")}\n\n${others}`,
            },
      );
      if (releaseNotesFallback === "skip") {
        expect(releases[0]).not.toHaveProperty("generate_release_notes");
        expect(core.warning).toHaveBeenCalledWith(
          "No changelog entry for pkg-b@1.0.0; leaving it out of the v1.0.0 release (release-notes-fallback: skip).",
        );
      }
      // Released either way: only the GitHub release leaves it out.
      expect(
        (result as { publishedPackages: unknown[] }).publishedPackages,
      ).toHaveLength(4);
    },
  );
});

// A stand-in shiprig with one package, whose `tag --dry-run` fails: what the
// action sees when it can't tell which tags a publish would create.
function tagUnreadableFixture(pkg: { name: string; version: string }) {
  return gitdir({
    "fake-shiprig": `#!/bin/sh
case "$1" in
  packages) echo '${JSON.stringify({
    packages: [
      {
        ...pkg,
        ecosystem: "node",
        dir: ".",
        changelog: "CHANGELOG.md",
        private: false,
        ignored: false,
      },
    ],
  })}' ;;
  config) echo '{}' ;;
  tag) echo "tag: something went wrong" >&2; exit 1 ;;
esac
exit 0
`,
    ".changeset/config.json": JSON.stringify({}),
    "package.json": JSON.stringify(pkg),
    "package-lock.json": "",
  });
}

// Packages released in lockstep under one shared tag: `shiprig tag --dry-run`
// prints `v1.0.0` once for lock-a and lock-b, and `v2.0.0` for lock-c, the
// one package at that version.
function sharedTagFixture(extra: Record<string, string> = {}) {
  return gitdir({
    ".changeset/config.json": JSON.stringify({ tagTemplate: "v${version}" }),
    "package.json": JSON.stringify({
      name: "root",
      private: true,
      workspaces: ["packages/*"],
    }),
    "package-lock.json": "",
    "packages/lock-a/package.json": JSON.stringify({
      name: "lock-a",
      version: "1.0.0",
    }),
    "packages/lock-b/package.json": JSON.stringify({
      name: "lock-b",
      version: "1.0.0",
    }),
    "packages/lock-c/package.json": JSON.stringify({
      name: "lock-c",
      version: "2.0.0",
    }),
    ...extra,
  });
}

describe("publish checks changelog entries first", () => {
  // Both packages' changelogs, with no entry for the version being released.
  async function withoutEntries(cwd: string) {
    await fs.writeFile(
      path.join(cwd, "packages/pkg-a/CHANGELOG.md"),
      "# pkg-a\n\n## 0.9.0\n\n- Older\n",
    );
    await fs.writeFile(
      path.join(cwd, "crates/crate-b/CHANGELOG.md"),
      "# crate-b\n\n## 0.2.0\n\n- Older\n",
    );
  }

  it("fails before the publish script runs, naming each package", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await withoutEntries(cwd);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    const run = runPublish({
      script: `touch published && ${process.env.SHIPRIG_BIN} tag`,
      github: createGithub(cwd),
      createGithubReleases: true,
      pushGitTags: true,
      cwd,
    });
    await expect(run).rejects.toThrow(
      /No changelog entry for the version about to be released: .*Nothing was published/,
    );
    const message = await run.catch((err: Error) => err.message);
    expect(message).toContain("pkg-a@1.0.0 (packages/pkg-a/CHANGELOG.md)");
    expect(message).toContain("crate-b@0.3.0 (crates/crate-b/CHANGELOG.md)");
    await expect(fs.access(path.join(cwd, "published"))).rejects.toThrow();
    const tags = await exec("git", ["tag", "--list"], { nodeOptions: { cwd } });
    expect(tags.stdout.trim()).toBe("");
    expect(mockedGithubMethods.repos.createRelease).not.toHaveBeenCalled();
  });

  it("names the package behind a v<version> tag (a single-package repository)", async () => {
    await using fixture = await gitdir({
      ".changeset/config.json": JSON.stringify({
        privatePackages: { version: true, tag: true },
      }),
      "package.json": JSON.stringify({
        name: "solo",
        version: "1.0.0",
        private: true,
      }),
      "package-lock.json": "",
      "CHANGELOG.md": "# solo\n\n## 0.9.0\n\n- Older\n",
    });
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    await expect(
      runPublish({
        script: "touch published",
        github: createGithub(cwd),
        createGithubReleases: true,
        pushGitTags: true,
        cwd,
      }),
    ).rejects.toThrow("solo@1.0.0 (CHANGELOG.md)");
    await expect(fs.access(path.join(cwd, "published"))).rejects.toThrow();
  });

  it("names every package behind a shared v<version> tag", async () => {
    await using fixture = await sharedTagFixture({
      "packages/lock-a/CHANGELOG.md": "# lock-a\n\n## 0.9.0\n\n- Older\n",
      "packages/lock-b/CHANGELOG.md": "# lock-b\n\n## 0.9.0\n\n- Older\n",
      "packages/lock-c/CHANGELOG.md": "# lock-c\n\n## 1.9.0\n\n- Older\n",
    });
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    const run = runPublish({
      script: "touch published",
      github: createGithub(cwd),
      createGithubReleases: true,
      pushGitTags: true,
      cwd,
    });
    const message = await run.then(
      () => "",
      (err: Error) => err.message,
    );
    expect(message).toContain(
      "lock-a@1.0.0 (packages/lock-a/CHANGELOG.md), lock-b@1.0.0 (packages/lock-b/CHANGELOG.md)",
    );
    // The one package at its tag's version is still checked, as before.
    expect(message).toContain("lock-c@2.0.0 (packages/lock-c/CHANGELOG.md)");
    await expect(fs.access(path.join(cwd, "published"))).rejects.toThrow();
  });

  it("names only the package missing its entry behind a shared v<version> tag", async () => {
    await using fixture = await sharedTagFixture({
      "packages/lock-a/CHANGELOG.md": "# lock-a\n\n## 1.0.0\n\n- First\n",
      "packages/lock-b/CHANGELOG.md": "# lock-b\n\n## 0.9.0\n\n- Older\n",
      "packages/lock-c/CHANGELOG.md": "# lock-c\n\n## 2.0.0\n\n- First\n",
    });
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    // Only lock-b is missing its entry: the shared tag's other package and
    // lock-c aren't named.
    const message = await runPublish({
      script: "touch published",
      github: createGithub(cwd),
      createGithubReleases: true,
      pushGitTags: true,
      cwd,
    }).then(
      () => "",
      (err: Error) => err.message,
    );
    expect(message).toMatch(
      /No changelog entry for the version about to be released: lock-b@1\.0\.0 \(packages\/lock-b\/CHANGELOG\.md\)\. Nothing was published/,
    );
  });

  it("fails before the publish script runs when it can't tell what would be tagged", async () => {
    await using fixture = await tagUnreadableFixture({
      name: "pkg",
      version: "1.0.0",
    });
    const cwd = fixture.path;
    await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    vi.stubEnv("SHIPRIG_BIN", path.join(cwd, "fake-shiprig"));

    await expect(
      runPublish({
        script: "touch published",
        github: createGithub(cwd),
        createGithubReleases: true,
        pushGitTags: true,
        cwd,
      }),
    ).rejects.toThrow(
      /Couldn't read which tags `shiprig tag --dry-run` would create.*Nothing was published/,
    );
    await expect(fs.access(path.join(cwd, "published"))).rejects.toThrow();
  });

  it.each(["generate", "skip"] as const)(
    "warns and publishes when it can't tell what would be tagged, with release-notes-fallback: %s",
    async (releaseNotesFallback) => {
      await using fixture = await tagUnreadableFixture({
        name: "pkg",
        version: "1.0.0",
      });
      const cwd = fixture.path;
      await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
      await updateGithubContext(cwd);
      vi.stubEnv("RUNNER_TEMP", cwd);
      vi.stubEnv("SHIPRIG_BIN", path.join(cwd, "fake-shiprig"));

      await runPublish({
        script: "touch published",
        github: createGithub(cwd),
        createGithubReleases: true,
        pushGitTags: true,
        releaseNotesFallback,
        cwd,
      });

      await fs.access(path.join(cwd, "published"));
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining(
          `changelog entries weren't checked before publishing (release-notes-fallback: ${releaseNotesFallback})`,
        ),
      );
    },
  );

  it("doesn't check when no GitHub releases are created", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await withoutEntries(cwd);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    const result = await runPublish({
      script: `${process.env.SHIPRIG_BIN} tag`,
      github: createGithub(cwd),
      createGithubReleases: false,
      pushGitTags: false,
      cwd,
    });
    expect(result.published).toBe(true);
  });

  it("lets GitHub generate the notes with release-notes-fallback: generate", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    // Only pkg-a's entry is missing; crate-b keeps its notes.
    await fs.writeFile(
      path.join(cwd, "packages/pkg-a/CHANGELOG.md"),
      "# pkg-a\n\n## 0.9.0\n\n- Older\n",
    );
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    const result = await runPublish({
      script: `${process.env.SHIPRIG_BIN} tag`,
      github: createGithub(cwd),
      createGithubReleases: true,
      pushGitTags: false,
      releaseNotesFallback: "generate",
      cwd,
    });

    expect(result.published).toBe(true);
    const calls = mockedGithubMethods.repos.createRelease.mock.calls.map(
      ([arg]) => arg,
    );
    const pkgA = calls.find((c) => c.tag_name === "pkg-a@1.0.0");
    expect(pkgA).toMatchObject({ generate_release_notes: true });
    expect(pkgA).not.toHaveProperty("body");
    expect(calls.find((c) => c.tag_name === "crate-b@0.3.0")?.body).toContain(
      "Rust first release",
    );
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("pkg-a@1.0.0 (packages/pkg-a/CHANGELOG.md)"),
    );
  });

  it('comments "released in" only for the packages that got a release', async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await withoutEntries(cwd);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    // Both releases are skipped, so there's no release to link: no comment
    // is attempted (the comment step starts by reading the release commit).
    await runPublish({
      script: `${process.env.SHIPRIG_BIN} tag`,
      github: createGithub(cwd),
      createGithubReleases: true,
      pushGitTags: true,
      commentReleasedPrs: true,
      releaseNotesFallback: "skip",
      cwd,
    });

    expect(mockedGithubMethods.repos.createRelease).not.toHaveBeenCalled();
    expect(mockedGithubMethods.repos.getCommit).not.toHaveBeenCalled();
  });

  it("creates no release for it with release-notes-fallback: skip", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await fs.writeFile(
      path.join(cwd, "packages/pkg-a/CHANGELOG.md"),
      "# pkg-a\n\n## 0.9.0\n\n- Older\n",
    );
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    const result = await runPublish({
      script: `${process.env.SHIPRIG_BIN} tag`,
      github: createGithub(cwd),
      createGithubReleases: true,
      pushGitTags: false,
      releaseNotesFallback: "skip",
      cwd,
    });

    expect(result.published).toBe(true);
    expect(
      mockedGithubMethods.repos.createRelease.mock.calls.map(
        ([arg]) => arg.tag_name,
      ),
    ).toEqual(["crate-b@0.3.0"]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("not creating the pkg-a@1.0.0 release"),
    );
  });
});

// A stand-in shiprig that logs each call: the real `publish --dry-run`
// would ask the npm registry from a test. Its one package, pkg@1.0.0, would
// be tagged.
function dryRunFixture(
  // null: no changelog at all.
  changelog: string | null = "# pkg\n\n## 1.0.0\n\n- First\n",
) {
  return gitdir({
    "fake-shiprig": `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls.log"
case "$1" in
packages) echo '${JSON.stringify({
      packages: [
        {
          name: "pkg",
          version: "1.0.0",
          ecosystem: "node",
          dir: ".",
          changelog: "CHANGELOG.md",
          private: false,
          ignored: false,
        },
      ],
    })}' ;;
tag) printf 'would tag pkg@1.0.0\\n\\n1 tag(s), 0 already present\\n' ;;
esac
exit 0
`,
    ".changeset/config.json": JSON.stringify({}),
    "package.json": JSON.stringify({ name: "pkg", version: "1.0.0" }),
    "package-lock.json": "",
    ...(changelog === null ? {} : { "CHANGELOG.md": changelog }),
  });
}

describe("dry run", () => {
  it("publishes, pushes, tags and releases nothing", async () => {
    await using fixture = await dryRunFixture();
    const cwd = fixture.path;
    await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    vi.stubEnv("SHIPRIG_BIN", path.join(cwd, "fake-shiprig"));
    const github = createGithub(cwd);
    const pushTag = vi.spyOn(github, "pushTag");

    const result = await runPublish({
      script: "touch published",
      github,
      createGithubReleases: true,
      pushGitTags: true,
      commentReleasedPrs: true,
      dryRun: true,
      cwd,
    });

    expect(result).toEqual({
      published: false,
      exitCode: 0,
      wouldRelease: [
        { name: "pkg", version: "1.0.0", tag: "pkg@1.0.0", release: true },
      ],
    });
    // The custom script never ran; shiprig's own dry run did.
    await expect(fs.access(path.join(cwd, "published"))).rejects.toThrow();
    const calls = await fs.readFile(path.join(cwd, "calls.log"), "utf8");
    expect(calls).toContain("publish --dry-run");
    expect(calls).not.toMatch(/^publish --yes/m);
    expect(calls).not.toMatch(/^tag$/m);
    expect(pushTag).not.toHaveBeenCalled();
    expect(mockedGithubMethods.repos.createRelease).not.toHaveBeenCalled();
    expect(mockedGithubMethods.repos.getCommit).not.toHaveBeenCalled();
    expect(mockedGithubMethods.issues.createComment).not.toHaveBeenCalled();
  });

  it.each([
    ["no entry, with release-notes-fallback: skip", "# pkg\n\n## 0.9.0\n"],
    ["no changelog", null],
  ])(
    "reports no GitHub release where a real run creates none (%s)",
    async (_, changelog) => {
      await using fixture = await dryRunFixture(changelog);
      const cwd = fixture.path;
      await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
      await updateGithubContext(cwd);
      vi.stubEnv("RUNNER_TEMP", cwd);
      vi.stubEnv("SHIPRIG_BIN", path.join(cwd, "fake-shiprig"));

      const result = await runPublish({
        github: createGithub(cwd),
        createGithubReleases: true,
        pushGitTags: true,
        releaseNotesFallback: "skip",
        dryRun: true,
        cwd,
      });

      expect(result).toMatchObject({
        wouldRelease: [{ tag: "pkg@1.0.0", release: false }],
      });
    },
  );

  it("says it can't tell, not \"nothing\", when the tags can't be read", async () => {
    await using fixture = await tagUnreadableFixture({
      name: "pkg",
      version: "1.0.0",
    });
    const cwd = fixture.path;
    await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    vi.stubEnv("SHIPRIG_BIN", path.join(cwd, "fake-shiprig"));

    const result = await runPublish({
      github: createGithub(cwd),
      createGithubReleases: false,
      pushGitTags: true,
      dryRun: true,
      cwd,
    });

    expect(result).toEqual({ published: false, exitCode: 0 });
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("can't say what a real run would tag or release"),
    );
  });

  it("still fails on a missing changelog entry, as the real run would", async () => {
    await using fixture = await createPolyglotFixture();
    const cwd = fixture.path;
    await fs.writeFile(
      path.join(cwd, "packages/pkg-a/CHANGELOG.md"),
      "# pkg-a\n\n## 0.9.0\n\n- Older\n",
    );
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);

    await expect(
      runPublish({
        github: createGithub(cwd),
        createGithubReleases: true,
        pushGitTags: true,
        dryRun: true,
        cwd,
      }),
    ).rejects.toThrow("pkg-a@1.0.0");
  });

  it("opens, updates and pushes no version PR, and writes nothing", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );
    const status = async () =>
      (await exec("git", ["status", "--porcelain"], { nodeOptions: { cwd } }))
        .stdout;
    const before = await status();
    const github = createGithub(cwd);
    const pushChanges = vi.spyOn(github, "pushChanges");
    const prepareBranch = vi.spyOn(github, "prepareBranch");

    const result = await runVersion({
      script: "touch versioned",
      github,
      cwd,
      dryRun: true,
    });

    expect(result).toEqual({
      pullRequestNumbers: [],
      dryRun: [
        {
          branch: "changeset-release/some-branch",
          title: expect.stringMatching(/^chore: release /),
          pullRequestNumber: undefined,
          held: false,
        },
      ],
    });
    expect(await status()).toBe(before);
    await expect(fs.access(path.join(cwd, "versioned"))).rejects.toThrow();
    const branches = await exec("git", ["branch", "--list"], {
      nodeOptions: { cwd },
    });
    expect(branches.stdout).not.toContain("changeset-release");
    expect(prepareBranch).not.toHaveBeenCalled();
    expect(pushChanges).not.toHaveBeenCalled();
    expect(commitChangesSinceBase).not.toHaveBeenCalled();
    expect(mockedGithubMethods.pulls.create).not.toHaveBeenCalled();
    expect(mockedGithubMethods.pulls.update).not.toHaveBeenCalled();
    expect(mockedGraphql).not.toHaveBeenCalled();
  });

  it("reports the version releaseAs sets, not the plan's", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "patch" },
          ],
          summary: "A fix",
        },
      ],
      cwd,
    );

    // The plan says 1.0.1; releaseAs makes it 2.0.0.
    const result = await runVersion({
      github: createGithub(cwd),
      cwd,
      releaseAs: { "changesets-dev-simple-project-pkg-a": "2.0.0" },
      dryRun: true,
    });

    expect(result.dryRun?.map((pr) => pr.title)).toEqual([
      "chore: release 2.0.0",
    ]);
  });

  it("names the version PR it would update", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list.mockImplementation(() => ({
      data: [{ number: 42, labels: [] }],
    }));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    const result = await runVersion({
      github: createGithub(cwd),
      cwd,
      prTitle: "Release it",
      dryRun: true,
    });

    expect(result.dryRun).toEqual([
      {
        branch: "changeset-release/some-branch",
        title: "Release it",
        pullRequestNumber: 42,
        held: false,
      },
    ]);
    expect(mockedGraphql).not.toHaveBeenCalled();
  });
});

describe("releaseAs", () => {
  const pkg = (name: string, version: string, bump?: string) =>
    ({
      name,
      version,
      bump,
      nextVersion: bump ? "1.1.0" : undefined,
      ecosystem: "node",
      dir: "/x",
      private: false,
      ignored: false,
      changelog: "/x/CHANGELOG.md",
    }) as ShiprigPackage;

  it("passes an entry for a releasing package below its version", () => {
    expect(
      releaseAsArgs({ a: "2.0.0" }, [pkg("a", "1.0.0", "minor")], undefined),
    ).toEqual(["a=2.0.0"]);
  });

  it("passes an entry at the package's own version when it's a first release", () => {
    // Not releasing in shiprig's plan, and already at the version: passed
    // anyway, since it's unreleased. shiprig refuses it if it's out after all.
    expect(
      releaseAsArgs({ a: "0.1.0" }, [pkg("a", "0.1.0")], undefined, ["a"]),
    ).toEqual(["a=0.1.0"]);
  });

  it("still skips the version it's at once that version is released", () => {
    expect(
      releaseAsArgs({ a: "0.1.0" }, [pkg("a", "0.1.0", "minor")], undefined),
    ).toEqual([]);
  });

  it("skips a package that isn't releasing, or is already there", () => {
    expect(
      releaseAsArgs(
        { idle: "2.0.0", done: "2.0.0", past: "2.0.0" },
        [
          pkg("idle", "1.0.0"),
          pkg("done", "2.0.0", "minor"),
          pkg("past", "2.1.0", "patch"),
        ],
        undefined,
      ),
    ).toEqual([]);
  });

  // Compared as whole versions: a prerelease sorts below its release, and
  // build metadata doesn't count.
  it("compares a target with a prerelease or build suffix as a whole version", () => {
    expect(
      releaseAsArgs(
        {
          released: "2.0.0-rc.1",
          below: "2.0.0-rc.1",
          built: "2.0.0+build.5",
          behind: "2.0.0+build.5",
          laterRc: "2.0.0-rc.1",
        },
        [
          // Already at 2.0.0, which is past 2.0.0-rc.1: nothing to do.
          pkg("released", "2.0.0", "patch"),
          pkg("below", "1.9.0", "minor"),
          // 2.0.0+build.5 is 2.0.0: already there.
          pkg("built", "2.0.0", "patch"),
          pkg("behind", "1.9.0", "minor"),
          // Already on a later prerelease of the same release: past it.
          pkg("laterRc", "2.0.0-rc.2", "patch"),
        ],
        undefined,
      ),
    ).toEqual(["below=2.0.0-rc.1", "behind=2.0.0+build.5"]);
  });

  it("waits out a prerelease", () => {
    expect(
      releaseAsArgs({ a: "2.0.0" }, [pkg("a", "1.0.0", "minor")], {
        tag: "next",
      }),
    ).toEqual([]);
  });

  // Prerelease or not: a typo would otherwise pass for the whole prerelease
  // and only fail at the stable release.
  it("refuses an unknown package during a prerelease too", () => {
    expect(() =>
      releaseAsArgs({ nope: "2.0.0" }, [pkg("a", "1.0.0", "minor")], {
        tag: "next",
      }),
    ).toThrow("isn't a package in this workspace");
  });

  it("refuses a package that isn't in the workspace", () => {
    expect(() => releaseAsArgs({ nope: "2.0.0" }, [], undefined)).toThrow(
      "isn't a package in this workspace",
    );
  });

  it("releases the version PR at the exact version", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));
    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));
    await writeChangesets(
      [
        {
          releases: [
            { name: "changesets-dev-simple-project-pkg-a", type: "minor" },
            { name: "changesets-dev-simple-project-pkg-b", type: "minor" },
          ],
          summary: "Awesome feature",
        },
      ],
      cwd,
    );

    const result = await runVersion({
      github: createGithub(cwd),
      cwd,
      releaseAs: { "changesets-dev-simple-project-pkg-a": "3.0.0" },
    });

    const title = mockedGithubMethods.pulls.create.mock.calls[0][0].title;
    expect(title).toContain("3.0.0");
    expect(title).toContain("1.1.0"); // pkg-b keeps its computed minor
    // The job summary is told every version the run wrote, since the plan
    // it was given was read before the override applied.
    expect(result.versions).toEqual(
      expect.arrayContaining([
        {
          name: "changesets-dev-simple-project-pkg-a",
          from: "1.0.0",
          to: "3.0.0",
        },
        {
          name: "changesets-dev-simple-project-pkg-b",
          from: "1.0.0",
          to: "1.1.0",
        },
      ]),
    );
  });

  it("reports packages that share a version file with the override", async () => {
    // A and B take their version from one Directory.Build.props.
    const csproj =
      '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n';
    await using fixture = await gitdir({
      ".changeset/config.json": JSON.stringify({}),
      "Directory.Build.props":
        "<Project>\n  <PropertyGroup>\n    <Version>1.0.0</Version>\n  </PropertyGroup>\n</Project>\n",
      "A/A.csproj": csproj,
      "B/B.csproj": csproj,
    });
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.list.mockImplementation(() => ({ data: [] }));
    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 123 },
    }));
    await writeChangesets(
      [
        {
          releases: [{ name: "A", type: "patch" }],
          summary: "Fix",
        },
      ],
      cwd,
    );

    const result = await runVersion({
      github: createGithub(cwd),
      cwd,
      releaseAs: { A: "2.0.0" },
    });

    // B was never named, but the shared file moved it with A: the summary
    // needs its version too, not the patch the plan read before the run.
    expect(result.versions).toEqual(
      expect.arrayContaining([
        { name: "A", from: "1.0.0", to: "2.0.0" },
        { name: "B", from: "1.0.0", to: "2.0.0" },
      ]),
    );
  });

  it("refuses releaseAs alongside a custom version script", async () => {
    await using fixture = await createSimpleProjectFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    await expect(
      runVersion({
        github: createGithub(cwd),
        cwd,
        script: "echo custom",
        releaseAs: { "changesets-dev-simple-project-pkg-a": "3.0.0" },
      }),
    ).rejects.toThrow("can't be combined with a custom version-script");
  });
});

describe("first release at the version on disk", () => {
  // A single package at 0.1.0 with nothing pending: Zoo UI before 0.1.0.
  function unreleased(extra: Record<string, string> = {}) {
    return gitdir({
      ".changeset/config.json": JSON.stringify({}),
      "package.json": JSON.stringify({ name: "solo", version: "0.1.0" }),
      "package-lock.json": "",
      ...extra,
    });
  }

  it("is a package releaseAs names at its own version with no changelog entry", async () => {
    await using fixture = await unreleased();
    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([
      "solo",
    ]);
  });

  it("isn't one once the changelog has the entry (the version PR merged)", async () => {
    await using fixture = await unreleased({
      "CHANGELOG.md": "# solo\n\n## 0.1.0\n\n- First release\n",
    });
    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([]);
  });

  it("isn't one once it's tagged", async () => {
    await using fixture = await unreleased();
    await exec("git", ["tag", "v0.1.0"], {
      nodeOptions: { cwd: fixture.path },
      throwOnError: true,
    });
    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([]);
  });

  it("isn't one when it can't tell whether the tag exists", async () => {
    // No changelog entry, but the tag lookup fails: the tag might be out.
    await using fixture = await tagUnreadableFixture({
      name: "solo",
      version: "0.1.0",
    });
    await fs.chmod(path.join(fixture.path, "fake-shiprig"), 0o755);
    vi.stubEnv("SHIPRIG_BIN", path.join(fixture.path, "fake-shiprig"));

    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([]);
    // The tag check's warning, not the config's: this got past the config.
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        "Couldn't read which tags `shiprig tag --dry-run` would create, so releaseAs",
      ),
    );
    expect(core.warning).not.toHaveBeenCalledWith(
      expect.stringContaining("shiprig couldn't read its config"),
    );
  });

  it('is one with "changelog": false in JSONC with a trailing comma', async () => {
    // shiprig writes the changelog entry whatever `changelog` says, so false
    // doesn't block a first release; the trailing comma is read as shiprig
    // reads it.
    await using fixture = await unreleased({
      ".changeset/config.json": '{ "changelog": false, }\n',
    });
    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([
      "solo",
    ]);
  });

  it("reads a config with comments", async () => {
    await using fixture = await unreleased({
      ".changeset/config.json":
        '{\n  // the default changelog\n  "baseBranch": "main" /* main */\n}\n',
    });
    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([
      "solo",
    ]);
  });

  it("reads the config from another location shiprig resolves", async () => {
    await using fixture = await unreleased();
    const changeset = path.join(fixture.path, ".changeset");
    await fs.rm(path.join(changeset, "config.json"));
    const alternative = path.join(changeset, "changerig.jsonc");
    await fs.writeFile(alternative, '{ "changelog": false, // here\n}\n');
    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([
      "solo",
    ]);

    // Broken there, it's the file read: unknown, so no first release.
    await fs.writeFile(alternative, "{ broken");
    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([]);
  });

  it.each([
    ["isn't valid", async (file: string) => fs.writeFile(file, "{ broken")],
    ["can't be read", async (file: string) => fs.chmod(file, 0o000)],
  ])("isn't one when the config %s, and says why", async (_, spoil) => {
    await using fixture = await unreleased();
    const file = path.join(fixture.path, ".changeset", "config.json");
    await spoil(file);
    try {
      expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([]);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("shiprig couldn't read its config"),
      );
    } finally {
      await fs.chmod(file, 0o644);
    }
  });

  it("is every package behind a shared v<version> tag", async () => {
    // Avalloy's four packages at 1.0.0 from one Directory.Build.props: one
    // `v1.0.0` tag for all of them, none of them released yet.
    await using fixture = await sharedTagFixture();
    const releaseAs = {
      "lock-a": "1.0.0",
      "lock-b": "1.0.0",
      "lock-c": "2.0.0",
    };
    expect(await firstReleases(fixture.path, releaseAs)).toEqual([
      "lock-a",
      "lock-b",
      "lock-c",
    ]);

    // Once the shared tag is out, neither of its packages is one.
    await exec("git", ["tag", "v1.0.0"], {
      nodeOptions: { cwd: fixture.path },
      throwOnError: true,
    });
    expect(await firstReleases(fixture.path, releaseAs)).toEqual(["lock-c"]);
  });

  it("isn't one for another version, or in pre mode", async () => {
    await using fixture = await unreleased();
    expect(await firstReleases(fixture.path, { solo: "0.2.0" })).toEqual([]);
    expect(await firstReleases(fixture.path, undefined)).toEqual([]);
    await fs.writeFile(
      path.join(fixture.path, ".changeset/pre.json"),
      JSON.stringify({ mode: "pre", tag: "next" }),
    );
    expect(await firstReleases(fixture.path, { solo: "0.1.0" })).toEqual([]);
  });

  it("opens a version PR releasing it at that version, titled for it", async () => {
    // A stand-in shiprig for the version step: shiprig 1.23.0 refuses
    // --release-as at the current version, which the rigsmith change allows.
    // The rest answers as shiprig does for a package with nothing pending.
    await using fixture = await unreleased({
      "fake-shiprig": `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls.log"
case "$1" in
  packages) echo '${JSON.stringify({
    packages: [
      {
        name: "solo",
        version: "0.1.0",
        ecosystem: "node",
        dir: ".",
        changelog: "CHANGELOG.md",
        private: false,
        ignored: false,
      },
    ],
  })}' ;;
  tag) printf 'would tag v0.1.0\\n\\n1 tag(s), 0 already present\\n' ;;
  config) echo '{}' ;;
  status) echo '{"releases":[]}' > "$3" ;;
  version) printf '# solo\\n\\n## 0.1.0\\n\\n- First release\\n' > CHANGELOG.md ;;
esac
exit 0
`,
    });
    const cwd = fixture.path;
    await fs.chmod(path.join(cwd, "fake-shiprig"), 0o755);
    await exec("git", ["add", "-A"], { nodeOptions: { cwd } });
    await exec("git", ["commit", "-m", "fake shiprig"], {
      nodeOptions: { cwd },
    });
    await updateGithubContext(cwd);
    vi.stubEnv("RUNNER_TEMP", cwd);
    vi.stubEnv("SHIPRIG_BIN", path.join(cwd, "fake-shiprig"));
    mockedGithubMethods.pulls.create.mockImplementationOnce(() => ({
      data: { number: 9 },
    }));

    const result = await runVersion({
      github: createGithub(cwd),
      cwd,
      releaseAs: { solo: "0.1.0" },
    });

    const calls = await fs.readFile(path.join(cwd, "calls.log"), "utf8");
    expect(calls).toContain("version --yes --release-as solo=0.1.0");
    expect(result).toMatchObject({
      pullRequestNumber: 9,
      versions: [{ name: "solo", from: "0.1.0", to: "0.1.0" }],
    });
    const [pr] = mockedGithubMethods.pulls.create.mock.calls[0];
    expect(pr.title).toBe("chore: release 0.1.0");
    expect(pr.body).toContain("## solo@0.1.0\n\n- First release");
  });
});

describe("separatePullRequests", () => {
  // Release groups arrive with shiprig 1.22.0 (`version --only`); against an
  // older pin the per-group runs can't happen, and the action says why.
  const hasGroups = execFileSync(
    process.env.SHIPRIG_BIN!,
    ["version", "--help"],
    { encoding: "utf8" },
  ).includes("--only");
  // Three packages with no links between them: a and b each have a
  // changeset; c has none.
  function createIndependentFixture() {
    const pkg = (name: string) => JSON.stringify({ name, version: "1.0.0" });
    return gitdir({
      node_modules: (api) => api.symlink(nodeModulesDir),
      ".changeset/config.json": JSON.stringify({}),
      "packages/a/package.json": pkg("@acme/a"),
      "packages/b/package.json": pkg("b"),
      "packages/c/package.json": pkg("c"),
      ".changeset/a-change.md": '---\n"@acme/a": minor\n---\n\nA feature\n',
      ".changeset/b-change.md": '---\n"b": patch\n---\n\nA fix\n',
      "package.json": JSON.stringify({
        name: "independent",
        version: "1.0.0",
        private: true,
        workspaces: ["packages/*"],
      }),
      "package-lock.json": "",
    });
  }

  const ownPr = (number: number, ref: string, labels: string[] = []) => ({
    number,
    head: { ref, repo: { full_name: "changesets/action" } },
    labels: labels.map((name) => ({ name })),
  });

  it("slugs a group name into a branch segment", () => {
    expect(branchSlug("@acme/lib")).toBe("acme-lib");
    expect(branchSlug("plain")).toBe("plain");
    expect(branchSlug("a..b")).toBe("a.b");
    expect(branchSlug("@@")).toBe("group");
    expect(branchSlug("x.lock")).toBe("x-lock");
  });

  it.runIf(hasGroups)("opens a version PR per release group", async () => {
    await using fixture = await createIndependentFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    mockedGithubMethods.pulls.create
      .mockImplementationOnce(() => ({ data: { number: 11 } }))
      .mockImplementationOnce(() => ({ data: { number: 12 } }));

    const result = await runVersion({
      github: createGithub(cwd),
      cwd,
      separatePullRequests: true,
    });

    const created = mockedGithubMethods.pulls.create.mock.calls.map(
      (c) => c[0] as { head: string; title: string },
    );
    expect(created.map((c) => c.head)).toEqual([
      "changeset-release/some-branch/acme-a",
      "changeset-release/some-branch/b",
    ]);
    // Each PR versions only its group.
    expect(created[0].title).toContain("1.1.0");
    expect(created[0].title).not.toContain("1.0.1");
    expect(created[1].title).toContain("1.0.1");
    expect(created[1].title).not.toContain("1.1.0");
    expect(result.pullRequestNumbers).toEqual([11, 12]);
    expect(result.pullRequestNumber).toBe(11);
    // The summary covers every group's versions, not just the last run's.
    expect(result.versions).toEqual([
      { name: "@acme/a", from: "1.0.0", to: "1.1.0" },
      { name: "b", from: "1.0.0", to: "1.0.1" },
    ]);
    expect(mockedGithubMethods.pulls.update).not.toHaveBeenCalled();
    // The first group's new changelog didn't follow into the second's branch.
    await expect(
      fs.access(path.join(cwd, "packages/a/CHANGELOG.md")),
    ).rejects.toThrow();
    await fs.access(path.join(cwd, "packages/b/CHANGELOG.md"));
  });

  it.runIf(hasGroups)(
    "closes a version PR whose group has nothing pending, unless it's held",
    async () => {
      await using fixture = await createIndependentFixture();
      const cwd = fixture.path;
      await updateGithubContext(cwd);
      const open = [
        ownPr(1, "changeset-release/some-branch"), // the single PR, from before
        ownPr(2, "changeset-release/some-branch/c"), // c released already
        ownPr(3, "changeset-release/some-branch/gone", ["release:hold"]),
        ownPr(4, "feature"), // not a version PR
        ownPr(6, "changeset-release/some-branch/b"), // b's, still current
        {
          ...ownPr(5, "changeset-release/some-branch/fork"),
          head: {
            ref: "changeset-release/some-branch/fork",
            repo: { full_name: "someone/action" },
          },
        },
      ];
      mockedGithubMethods.pulls.list.mockImplementation(
        (args: { head?: string }) => ({
          // A group's own lookup (by head) finds nothing, so it creates.
          data: args.head === undefined ? open : [],
        }),
      );
      mockedGithubMethods.pulls.create.mockImplementation(() => ({
        data: { number: 20 },
      }));

      await runVersion({
        github: createGithub(cwd),
        cwd,
        separatePullRequests: true,
      });

      const closed = mockedGithubMethods.pulls.update.mock.calls.map(
        (c) => (c[0] as { pull_number: number }).pull_number,
      );
      expect(closed).toEqual([1, 2]);
      expect(
        mockedGithubMethods.issues.createComment.mock.calls.map(
          (c) => c[0].issue_number,
        ),
      ).toEqual([1, 2]);
    },
  );

  it.skipIf(hasGroups)("says which shiprig it needs", async () => {
    await using fixture = await createIndependentFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    await expect(
      runVersion({
        github: createGithub(cwd),
        cwd,
        separatePullRequests: true,
      }),
    ).rejects.toThrow("needs shiprig 1.22.0");
    expect(mockedGithubMethods.pulls.create).not.toHaveBeenCalled();
  });

  it("refuses a custom version script", async () => {
    await using fixture = await createIndependentFixture();
    const cwd = fixture.path;
    await updateGithubContext(cwd);
    await expect(
      runVersion({
        github: createGithub(cwd),
        cwd,
        script: "echo custom",
        separatePullRequests: true,
      }),
    ).rejects.toThrow("version-script");
  });
});

describe("releaseTitle", () => {
  it("names one shared version once", () => {
    expect(releaseTitle([{ name: "tool", version: "1.2.0" }])).toBe(
      "chore: release 1.2.0",
    );
    expect(
      releaseTitle([
        { name: "@acme/core", version: "2.0.0" },
        { name: "@acme/cli", version: "2.0.0" },
      ]),
    ).toBe("chore: release 2.0.0");
  });

  it("names up to three packages at different versions, sorted, with short names", () => {
    expect(
      releaseTitle([
        { name: "github.com/acme/tool/ui", version: "0.5.0" },
        { name: "github.com/acme/tool", version: "1.2.0" },
        { name: "@acme/cli", version: "3.0.0" },
      ]),
    ).toBe("chore: release @acme/cli@3.0.0, tool@1.2.0, ui@0.5.0");
  });

  it("keeps full names where short names would collide", () => {
    expect(
      releaseTitle([
        { name: "github.com/a/x/ui", version: "1.0.0" },
        { name: "github.com/b/y/ui", version: "2.0.0" },
        { name: "github.com/a/x", version: "3.0.0" },
      ]),
    ).toBe(
      "chore: release github.com/a/x/ui@1.0.0, github.com/b/y/ui@2.0.0, x@3.0.0",
    );
  });

  it("counts more than three", () => {
    expect(
      releaseTitle(
        ["a", "b", "c", "d"].map((name, i) => ({ name, version: `1.${i}.0` })),
      ),
    ).toBe("chore: release 4 packages");
  });

  it("falls back to the bare prefix when nothing changed", () => {
    expect(releaseTitle([])).toBe("chore: release");
  });
});

describe("publishDecision", () => {
  function github(merged: boolean) {
    return { isVersionPrMerge: vi.fn(() => Promise.resolve(merged)) };
  }

  it("publishes the push that merges the version PR", async () => {
    const gh = github(true);
    const d = await publishDecision({
      github: gh,
      publishOn: "version-pr-merge",
      eventName: "push",
      base: "main",
    });
    expect(d.publish).toBe(true);
    expect(gh.isVersionPrMerge).toHaveBeenCalledWith(
      "changeset-release/main",
      "main",
    );
  });

  it("skips any other push", async () => {
    const d = await publishDecision({
      github: github(false),
      publishOn: "version-pr-merge",
      eventName: "push",
      base: "main",
    });
    expect(d).toMatchObject({ publish: false });
    expect(d.reason).toContain("isn't the merge of the version PR");
    expect(d.reason).toContain("if the workflow allows one");
  });

  it("always publishes a run started by hand", async () => {
    const gh = github(false);
    const d = await publishDecision({
      github: gh,
      publishOn: "version-pr-merge",
      eventName: "workflow_dispatch",
      base: "main",
    });
    expect(d.publish).toBe(true);
    expect(gh.isVersionPrMerge).not.toHaveBeenCalled();
  });

  it.each(["schedule", "pull_request", "workflow_run"])(
    "doesn't publish a %s run",
    async (eventName) => {
      const gh = github(true);
      const d = await publishDecision({
        github: gh,
        publishOn: "version-pr-merge",
        eventName,
        base: "main",
      });
      expect(d.publish).toBe(false);
      expect(gh.isVersionPrMerge).not.toHaveBeenCalled();
    },
  );

  it("publishes on every push with every-push", async () => {
    const d = await publishDecision({
      github: github(false),
      publishOn: "every-push",
      eventName: "push",
      base: "main",
    });
    expect(d.publish).toBe(true);
  });

  it("rejects an unknown publish-on", async () => {
    await expect(
      publishDecision({
        github: github(true),
        publishOn: "sometimes",
        eventName: "push",
        base: "main",
      }),
    ).rejects.toThrow("Invalid publish-on: sometimes");
  });
});
