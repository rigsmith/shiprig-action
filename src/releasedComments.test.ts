import * as core from "@actions/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CommentOctokit,
  commentBody,
  commentReleasedPrs,
  namesPackage,
  referencesIn,
} from "./releasedComments.ts";

vi.mock("@actions/github", () => ({
  context: { repo: { owner: "acme", repo: "widgets" } },
}));
vi.mock("@actions/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@actions/core")>()),
  info: vi.fn(),
  warning: vi.fn(),
}));

afterEach(() => {
  vi.clearAllMocks();
});

const SERVER = "https://github.com";

// A repository as the API sees it: the release commit's removed files, each
// changeset's text at the parent, the commit that added it, and that commit's
// pull request.
function fakeGitHub(opts: {
  removed: string[];
  changesets: Record<string, string>;
  addedBy: Record<string, number>; // changeset path -> pull request
  existingComments?: Record<number, string[]>;
  failComment?: number;
  otherFiles?: number; // unrelated files in the commit, before the changesets
  edits?: Record<string, number>; // commits editing a changeset after it was added
  failLookup?: string; // a changeset whose history can't be read
}) {
  const files = [
    ...Array.from({ length: opts.otherFiles ?? 0 }, (_, i) => ({
      filename: `packages/p${i}/CHANGELOG.md`,
      status: "modified",
    })),
    ...opts.removed.map((filename) => ({ filename, status: "removed" })),
  ];
  const created: { pr: number; body: string }[] = [];
  const octokit: CommentOctokit = {
    rest: {
      repos: {
        getCommit: async ({ per_page, page }) => ({
          data: {
            parents: [{ sha: "parent" }],
            files: files.slice((page - 1) * per_page, page * per_page),
          },
        }),
        getContent: async ({ path }) => ({
          data: {
            content: Buffer.from(opts.changesets[path] ?? "").toString(
              "base64",
            ),
          },
        }),
        listCommits: async ({ path, per_page, page }) => {
          if (path === opts.failLookup) throw new Error("Server Error");
          // newest first; the last is the commit that added the file
          const all = [
            ...Array.from({ length: opts.edits?.[path] ?? 1 }, (_, i) => ({
              sha: `edit-${i}-of-${path}`,
            })),
            { sha: `add-of-${path}` },
          ];
          return { data: all.slice((page - 1) * per_page, page * per_page) };
        },
        listPullRequestsAssociatedWithCommit: async ({ commit_sha }) => {
          const path = commit_sha.replace(/^add-of-/, "");
          const pr = opts.addedBy[path];
          return {
            data:
              commit_sha.startsWith("add-of-") && pr !== undefined
                ? [{ number: pr, merged_at: "2026-09-23T00:00:00Z" }]
                : [],
          };
        },
      },
      issues: {
        listComments: async ({ issue_number, per_page, page }) => ({
          data: (opts.existingComments?.[issue_number] ?? [])
            .slice((page - 1) * per_page, page * per_page)
            .map((body) => ({ body })),
        }),
        createComment: async ({ issue_number, body }) => {
          if (issue_number === opts.failComment) {
            throw new Error("Resource not accessible by integration");
          }
          created.push({ pr: issue_number, body });
          return {};
        },
      },
    },
  };
  return { octokit, created };
}

const cs = (frontmatter: string) => `---\n${frontmatter}\n---\n\nA change\n`;

describe("commentReleasedPrs", () => {
  it("comments on the pull request that added each consumed changeset", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/brave-owls.md"],
      changesets: { ".changeset/brave-owls.md": cs('"widgets": minor') },
      addedBy: { ".changeset/brave-owls.md": 42 },
    });

    const commented = await commentReleasedPrs({
      octokit,
      sha: "release-sha",
      released: [{ name: "widgets", version: "1.2.0", tag: "v1.2.0" }],
      serverUrl: SERVER,
    });

    expect(commented).toEqual([42]);
    expect(created).toHaveLength(1);
    expect(created[0].body).toContain(
      "[`widgets@1.2.0`](https://github.com/acme/widgets/releases/tag/v1.2.0)",
    );
    expect(created[0].body).toContain(
      "<!-- shiprig-action:released release-sha widgets@1.2.0 -->",
    );
  });

  it("credits each pull request only for the packages its changesets named", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md", ".changeset/b.md"],
      changesets: {
        ".changeset/a.md": cs('"pkg-a": patch'),
        ".changeset/b.md": cs('"pkg-a": minor\n"pkg-b": minor'),
      },
      addedBy: { ".changeset/a.md": 1, ".changeset/b.md": 2 },
    });

    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [
        { name: "pkg-a", version: "1.1.0", tag: "pkg-a@1.1.0" },
        { name: "pkg-b", version: "2.1.0", tag: "pkg-b@2.1.0" },
      ],
      serverUrl: SERVER,
    });

    const byPr = Object.fromEntries(created.map((c) => [c.pr, c.body]));
    expect(byPr[1]).toContain("pkg-a@1.1.0");
    expect(byPr[1]).not.toContain("pkg-b@2.1.0");
    expect(byPr[2]).toContain("pkg-a@1.1.0");
    expect(byPr[2]).toContain("pkg-b@2.1.0");
  });

  it("merges two changesets from one pull request into one comment", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md", ".changeset/b.md"],
      changesets: {
        ".changeset/a.md": cs('"pkg-a": patch'),
        ".changeset/b.md": cs('"pkg-b": patch'),
      },
      addedBy: { ".changeset/a.md": 7, ".changeset/b.md": 7 },
    });

    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [
        { name: "pkg-a", version: "1.0.1", tag: "pkg-a@1.0.1" },
        { name: "pkg-b", version: "1.0.1", tag: "pkg-b@1.0.1" },
      ],
      serverUrl: SERVER,
    });

    expect(created).toHaveLength(1);
    expect(created[0].body).toContain("pkg-a@1.0.1");
    expect(created[0].body).toContain("pkg-b@1.0.1");
  });

  it("finds consumed changesets past the first page of the commit's files", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md"],
      changesets: { ".changeset/a.md": cs('"widgets": patch') },
      addedBy: { ".changeset/a.md": 42 },
      otherFiles: 250,
    });
    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
      serverUrl: SERVER,
    });
    expect(created.map((c) => c.pr)).toEqual([42]);
  });

  it("finds the adding commit of a changeset edited more than a page of times", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md"],
      changesets: { ".changeset/a.md": cs('"widgets": patch') },
      addedBy: { ".changeset/a.md": 42 },
      edits: { ".changeset/a.md": 150 },
    });
    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
      serverUrl: SERVER,
    });
    expect(created.map((c) => c.pr)).toEqual([42]);
  });

  it("still comments for the other changesets when one can't be traced", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md", ".changeset/b.md"],
      changesets: {
        ".changeset/a.md": cs('"widgets": patch'),
        ".changeset/b.md": cs('"widgets": patch'),
      },
      addedBy: { ".changeset/a.md": 1, ".changeset/b.md": 2 },
      failLookup: ".changeset/a.md",
    });
    const commented = await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
      serverUrl: SERVER,
    });
    expect(commented).toEqual([2]);
    expect(created.map((c) => c.pr)).toEqual([2]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("added .changeset/a.md"),
    );
  });

  it("doesn't comment twice on a re-run", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md"],
      changesets: { ".changeset/a.md": cs('"widgets": patch') },
      addedBy: { ".changeset/a.md": 42 },
      existingComments: {
        42: ["🚀 Released in: …\n<!-- shiprig-action:released s -->"],
      },
    });

    const commented = await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
      serverUrl: SERVER,
    });

    expect(commented).toEqual([]);
    expect(created).toHaveLength(0);
  });

  it("finds its earlier comment past the first page of comments", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md"],
      changesets: { ".changeset/a.md": cs('"widgets": patch') },
      addedBy: { ".changeset/a.md": 42 },
      existingComments: {
        42: [
          ...Array.from({ length: 150 }, (_, i) => `review comment ${i}`),
          "🚀 Released in: …\n<!-- shiprig-action:released s -->",
        ],
      },
    });

    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
      serverUrl: SERVER,
    });

    expect(created).toHaveLength(0);
  });

  it("does nothing when the commit consumed no changesets (the README doesn't count)", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/README.md", "docs/old.md"],
      changesets: {},
      addedBy: {},
    });

    expect(
      await commentReleasedPrs({
        octokit,
        sha: "s",
        released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
        serverUrl: SERVER,
      }),
    ).toEqual([]);
    expect(created).toHaveLength(0);
  });

  it("skips a changeset that names no released package", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md"],
      changesets: { ".changeset/a.md": cs('"an-ignored-package": patch') },
      addedBy: { ".changeset/a.md": 42 },
    });

    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
      serverUrl: SERVER,
    });

    expect(created).toHaveLength(0);
  });

  it("warns and carries on when one comment fails", async () => {
    const { octokit, created } = fakeGitHub({
      removed: [".changeset/a.md", ".changeset/b.md"],
      changesets: {
        ".changeset/a.md": cs('"widgets": patch'),
        ".changeset/b.md": cs('"widgets": patch'),
      },
      addedBy: { ".changeset/a.md": 1, ".changeset/b.md": 2 },
      failComment: 1,
    });

    const commented = await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
      serverUrl: SERVER,
    });

    expect(commented).toEqual([2]);
    expect(created.map((c) => c.pr)).toEqual([2]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't comment on #1"),
    );
  });

  it("never throws: the release has already gone out", async () => {
    const octokit = {
      rest: {
        repos: {
          getCommit: async () => {
            throw new Error("Server Error");
          },
        },
      },
    } as unknown as CommentOctokit;

    await expect(
      commentReleasedPrs({
        octokit,
        sha: "s",
        released: [{ name: "widgets", version: "1.0.1", tag: "v1.0.1" }],
        serverUrl: SERVER,
      }),
    ).resolves.toEqual([]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("Server Error"),
    );
  });
});

describe("releases from commits (no changesets consumed)", () => {
  // A commit that removed no changesets, and an API that knows which merged
  // pull request each commit came from.
  function commitsGitHub(
    prOf: Record<string, number>,
    failOnce = new Set<string>(),
  ) {
    const created: { pr: number; body: string }[] = [];
    const lookups: string[] = [];
    const octokit: CommentOctokit = {
      rest: {
        repos: {
          getCommit: async ({ ref }) => ({
            data: {
              sha: ref === "s" ? "s" : `${ref}-full`,
              parents: [{ sha: "parent" }],
              files: [],
            },
          }),
          getContent: async () => ({ data: {} }),
          listCommits: async () => ({ data: [] }),
          listPullRequestsAssociatedWithCommit: async ({ commit_sha }) => {
            lookups.push(commit_sha);
            if (failOnce.delete(commit_sha)) throw new Error("502");
            const pr = prOf[commit_sha.replace(/-full$/, "")];
            return {
              data:
                pr === undefined
                  ? []
                  : [{ number: pr, merged_at: "2026-09-23T00:00:00Z" }],
            };
          },
        },
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async ({ issue_number, body }) => {
            created.push({ pr: issue_number, body });
            return {};
          },
        },
      },
    };
    return { octokit, created, lookups };
  }

  it("looks a commit up once when several packages' sections name it", async () => {
    const { octokit, created, lookups } = commitsGitHub({ abc1234: 40 });
    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: ["widgets", "gadgets"].map((name) => ({
        name,
        version: "1.2.0",
        tag: `${name}@1.2.0`,
        notes: "- abc1234: feat: a shared thing\n",
      })),
      serverUrl: SERVER,
    });
    expect(lookups).toEqual(["abc1234-full"]);
    expect(created.map((c) => c.pr)).toEqual([40]);
    expect(created[0].body).toContain("widgets@1.2.0");
    expect(created[0].body).toContain("gadgets@1.2.0");
  });

  it("tries a failed lookup again for the next package", async () => {
    const { octokit, created, lookups } = commitsGitHub(
      { abc1234: 40 },
      new Set(["abc1234-full"]),
    );
    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: ["widgets", "gadgets"].map((name) => ({
        name,
        version: "1.2.0",
        tag: `${name}@1.2.0`,
        notes: "- abc1234: feat: a shared thing\n",
      })),
      serverUrl: SERVER,
    });
    expect(lookups).toEqual(["abc1234-full", "abc1234-full"]);
    expect(created.map((c) => c.pr)).toEqual([40]);
    expect(created[0].body).toContain("gadgets@1.2.0");
  });

  it("credits the pull requests a changelog-github section links", async () => {
    const { octokit, created } = commitsGitHub({});
    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [
        {
          name: "widgets",
          version: "1.2.0",
          tag: "v1.2.0",
          notes:
            "### Minor Changes\n\n- [#31](https://github.com/acme/widgets/pull/31) [`abc1234`](https://github.com/acme/widgets/commit/abc1234) Thanks! - feat: a thing\n",
        },
      ],
      serverUrl: SERVER,
    });
    expect(created.map((c) => c.pr)).toEqual([31]);
  });

  it("maps a changelog-git section's commits to their pull requests", async () => {
    const { octokit, created } = commitsGitHub({ abc1234: 40, def5678: 41 });
    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [
        {
          name: "widgets",
          version: "1.2.0",
          tag: "v1.2.0",
          notes: "- abc1234: feat: a thing\n- def5678: fix: another\n",
        },
      ],
      serverUrl: SERVER,
    });
    expect(created.map((c) => c.pr).sort()).toEqual([40, 41]);
  });

  it("credits each package only for its own section's references", async () => {
    const { octokit, created } = commitsGitHub({});
    await commentReleasedPrs({
      octokit,
      sha: "s",
      released: [
        {
          name: "pkg-a",
          version: "1.1.0",
          tag: "pkg-a@1.1.0",
          notes: "- [#1](https://github.com/acme/widgets/pull/1) - a\n",
        },
        {
          name: "pkg-b",
          version: "2.0.1",
          tag: "pkg-b@2.0.1",
          notes: "- [#2](https://github.com/acme/widgets/pull/2) - b\n",
        },
      ],
      serverUrl: SERVER,
    });
    const byPr = Object.fromEntries(created.map((c) => [c.pr, c.body]));
    expect(byPr[1]).toContain("pkg-a@1.1.0");
    expect(byPr[1]).not.toContain("pkg-b");
    expect(byPr[2]).toContain("pkg-b@2.0.1");
  });

  it("comments on nothing when the changelog references nothing", async () => {
    const { octokit, created } = commitsGitHub({});
    expect(
      await commentReleasedPrs({
        octokit,
        sha: "s",
        released: [
          {
            name: "widgets",
            version: "1.2.0",
            tag: "v1.2.0",
            notes: "- **cli:** a plain entry\n",
          },
        ],
        serverUrl: SERVER,
      }),
    ).toEqual([]);
    expect(created).toHaveLength(0);
  });
});

// The version PR merged at "release", and the run started on "later", a
// commit after it that removed no changesets. The changelog's own commits,
// newest first, are `changelogCommits`, each with its text.
function laterRunGitHub(
  changelogCommits: [string, string][],
  failRead?: string, // a changelog commit whose read fails with a 500
  existingComments: Record<number, string[]> = {},
) {
  const CHANGELOG = "packages/widgets/CHANGELOG.md";
  const created: { pr: number; body: string }[] = [];
  const getCommit = vi.fn(async ({ ref }: { ref: string }) => ({
    data: {
      parents: [{ sha: `parent-of-${ref}` }],
      files:
        ref === "release"
          ? [
              { filename: CHANGELOG, status: "modified" },
              { filename: ".changeset/brave-owls.md", status: "removed" },
            ]
          : [{ filename: "src/fix.ts", status: "modified" }],
    },
  }));
  const octokit: CommentOctokit = {
    rest: {
      repos: {
        getCommit,
        getContent: async ({ path, ref, mediaType }) => {
          let text: string | undefined;
          if (path === CHANGELOG && ref === failRead) {
            throw Object.assign(new Error("Server Error"), { status: 500 });
          }
          if (path === CHANGELOG) {
            text = changelogCommits.find(([sha]) => sha === ref)?.[1];
          } else if (ref === "parent-of-release") {
            text = cs('"widgets": minor');
          }
          if (text === undefined) {
            throw Object.assign(new Error("Not Found"), { status: 404 });
          }
          // Only the raw media type gets a changelog's text: past 1 MB the
          // base64 `content` is empty.
          if (path === CHANGELOG) {
            return {
              data: mediaType?.format === "raw" ? text : { content: "" },
            };
          }
          return { data: { content: Buffer.from(text).toString("base64") } };
        },
        listCommits: async ({ path, per_page }) => ({
          data:
            path === CHANGELOG
              ? changelogCommits.slice(0, per_page).map(([sha]) => ({ sha }))
              : [{ sha: "add-of-brave-owls" }],
        }),
        listPullRequestsAssociatedWithCommit: async ({ commit_sha }) => ({
          data:
            commit_sha === "add-of-brave-owls"
              ? [{ number: 42, merged_at: "2026-09-23T00:00:00Z" }]
              : [],
        }),
      },
      issues: {
        listComments: async ({ issue_number }) => ({
          data: (existingComments[issue_number] ?? []).map((body) => ({
            body,
          })),
        }),
        createComment: async ({ issue_number, body }) => {
          created.push({ pr: issue_number, body });
          return {};
        },
      },
    },
  };
  const released = {
    name: "widgets",
    version: "1.2.0",
    tag: "v1.2.0",
    changelog: { path: CHANGELOG },
  };
  return { octokit, created, getCommit, released };
}

describe("a run on a later commit than the release (started by hand)", () => {
  it("reads the commit that added the version's changelog entry", async () => {
    const { octokit, created, released } = laterRunGitHub([
      ["typo-fix", "# widgets\n\n## 1.2.0\n\n- A feature (fixed typo)\n"],
      ["release", "# widgets\n\n## 1.2.0\n\n- A feature\n"],
      ["older", "# widgets\n\n## 1.1.0\n\n- Older\n"],
    ]);

    const commented = await commentReleasedPrs({
      octokit,
      sha: "later",
      released: [released],
      serverUrl: SERVER,
    });

    expect(commented).toEqual([42]);
    expect(created[0].body).toContain("widgets@1.2.0");
    expect(created[0].body).toContain(
      "<!-- shiprig-action:released release widgets@1.2.0 -->",
    );
  });

  it("finds the entry in the package's section of a shared changelog", async () => {
    const { octokit, created, released } = laterRunGitHub([
      ["release", "# Lib\n\n## 1.2.0\n\n- Lib\n\n# Widgets\n\n## 1.2.0\n"],
      // Lib was at 1.2.0 already; Widgets wasn't.
      ["older", "# Lib\n\n## 1.2.0\n\n- Lib\n\n# Widgets\n\n## 1.1.0\n"],
    ]);

    await commentReleasedPrs({
      octokit,
      sha: "later",
      released: [
        {
          ...released,
          changelog: { ...released.changelog, section: "Widgets" },
        },
      ],
      serverUrl: SERVER,
    });

    expect(created.map((c) => c.pr)).toEqual([42]);
  });

  it("doesn't credit an older release when no commit added this version", async () => {
    const { octokit, created, getCommit, released } = laterRunGitHub([
      ["older", "# widgets\n\n## 1.1.0\n\n- Older\n"],
      ["release", "# widgets\n\n## 1.0.0\n"],
    ]);

    const commented = await commentReleasedPrs({
      octokit,
      sha: "later",
      released: [released],
      serverUrl: SERVER,
    });

    expect(commented).toEqual([]);
    expect(created).toHaveLength(0);
    expect(getCommit).not.toHaveBeenCalledWith(
      expect.objectContaining({ ref: "release" }),
    );
  });

  it.each([
    [
      "an older comment, marked with the merge commit alone",
      "🚀 Released in:\n\n- [`widgets@1.2.0`](https://github.com/acme/widgets/releases/tag/v1.2.0)\n\n<sub>Posted by shiprig-action.</sub>\n<!-- shiprig-action:released merge-sha -->",
    ],
    [
      "a comment marked with the merge commit and its versions",
      "🚀 Released in:\n…\n<!-- shiprig-action:released merge-sha widgets@1.2.0 -->",
    ],
  ])(
    "doesn't comment again after the merge's run posted %s",
    async (_, body) => {
      // The merge's own run read the merge commit M ("merge-sha"); this run
      // reads the version commit V ("release") under it.
      const { octokit, created, released } = laterRunGitHub(
        [
          ["release", "# widgets\n\n## 1.2.0\n\n- A feature\n"],
          ["older", "# widgets\n\n## 1.1.0\n"],
        ],
        undefined,
        { 42: [body] },
      );

      const commented = await commentReleasedPrs({
        octokit,
        sha: "later",
        released: [released],
        serverUrl: SERVER,
      });

      expect(commented).toEqual([]);
      expect(created).toHaveLength(0);
    },
  );

  it("still comments when the earlier comment was for another version", async () => {
    const { octokit, created, released } = laterRunGitHub(
      [
        ["release", "# widgets\n\n## 1.2.0\n\n- A feature\n"],
        ["older", "# widgets\n\n## 1.1.0\n"],
      ],
      undefined,
      { 42: ["<!-- shiprig-action:released old-sha widgets@1.1.0 -->"] },
    );

    await commentReleasedPrs({
      octokit,
      sha: "later",
      released: [released],
      serverUrl: SERVER,
    });

    expect(created.map((c) => c.pr)).toEqual([42]);
  });

  it("credits a package no consumed changeset named from its changelog notes", async () => {
    // widgets' release commit consumed a changeset for widgets only; gadgets
    // was released too, and its notes link #77.
    const { octokit, created, released } = laterRunGitHub([
      ["release", "# widgets\n\n## 1.2.0\n\n- A feature\n"],
      ["older", "# widgets\n\n## 1.1.0\n"],
    ]);

    const commented = await commentReleasedPrs({
      octokit,
      sha: "later",
      released: [
        released,
        {
          name: "gadgets",
          version: "3.0.0",
          tag: "gadgets@3.0.0",
          notes:
            "- [#77](https://github.com/acme/widgets/pull/77) A gadget fix\n",
        },
      ],
      serverUrl: SERVER,
    });

    expect(commented).toEqual([42, 77]);
    const byPr = Object.fromEntries(created.map((c) => [c.pr, c.body]));
    expect(byPr[42]).toContain("widgets@1.2.0");
    expect(byPr[42]).not.toContain("gadgets@3.0.0");
    expect(byPr[77]).toContain("gadgets@3.0.0");
  });

  it("gives up, rather than guessing, when a changelog read fails", async () => {
    // Reading "release" fails; taking that as "no entry" would stop the walk
    // at "typo-fix", a commit that consumed nothing.
    const { octokit, created, getCommit, released } = laterRunGitHub(
      [
        ["typo-fix", "# widgets\n\n## 1.2.0\n\n- A feature (fixed typo)\n"],
        ["release", "# widgets\n\n## 1.2.0\n\n- A feature\n"],
        ["older", "# widgets\n\n## 1.1.0\n\n- Older\n"],
      ],
      "release",
    );

    const commented = await commentReleasedPrs({
      octokit,
      sha: "later",
      released: [released],
      serverUrl: SERVER,
    });

    expect(commented).toEqual([]);
    expect(created).toHaveLength(0);
    expect(getCommit).not.toHaveBeenCalledWith(
      expect.objectContaining({ ref: "typo-fix" }),
    );
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        "Couldn't find the commit that released widgets@1.2.0: Server Error",
      ),
    );
  });

  it("gives up when every commit it can look at has the entry", async () => {
    const { octokit, created, released } = laterRunGitHub([
      ...Array.from({ length: 30 }, (_, i): [string, string] => [
        `edit-${i}`,
        "## 1.2.0\n",
      ]),
      ["release", "## 1.2.0\n"],
    ]);

    await commentReleasedPrs({
      octokit,
      sha: "later",
      released: [released],
      serverUrl: SERVER,
    });

    expect(created).toHaveLength(0);
  });

  it("reads the run's own commit when it consumed the changesets", async () => {
    const { octokit, created, getCommit, released } = laterRunGitHub([
      ["release", "## 1.2.0\n"],
    ]);

    await commentReleasedPrs({
      octokit,
      sha: "release",
      released: [released],
      serverUrl: SERVER,
    });

    expect(created.map((c) => c.pr)).toEqual([42]);
    expect(getCommit).toHaveBeenCalledTimes(1);
  });
});

describe("referencesIn", () => {
  it("finds this repository's pull request links and both commit forms", () => {
    const refs = referencesIn(
      [
        "- [#31](https://github.com/acme/widgets/pull/31) [`abc1234`](https://github.com/acme/widgets/commit/abc1234) - a",
        "- [#9](https://github.com/someone/else/pull/9) - not ours",
        "- def5678: fix: another",
      ].join("\n"),
    );
    expect(refs.pullRequests).toEqual([31]);
    expect(refs.commits.sort()).toEqual(["abc1234", "def5678"]);
  });
});

describe("namesPackage", () => {
  it.each([
    ['"widgets": minor', "widgets", true],
    ["widgets: minor", "widgets", true],
    ["'@acme/widgets': patch", "@acme/widgets", true],
    // shiprig's conventional form: type/scope lines, then the quoted package
    [
      'type: fix\nscope: cli\n"github.com/acme/tool"',
      "github.com/acme/tool",
      true,
    ],
    ['"widgets-extra": minor', "widgets", false],
    ['"github.com/acme/tool/ui"', "github.com/acme/tool", false],
    // a scope line isn't a package key
    ['type: fix\nscope: widgets\n"github.com/acme/tool"', "widgets", false],
    ['  "widgets": minor', "widgets", true],
    // metadata lines aren't package entries, even for packages named so
    ['type: fix\nscope: cli\n"widgets"', "type", false],
    ['type: fix\nscope: cli\n"widgets"', "scope", false],
    ['"type": minor', "type", true],
    ['"scope": patch', "scope", true],
    ["widgets:", "widgets", true],
    // shiprig's metadata keys, even with a bump word for a value
    ["scope: patch", "scope", false],
    ["type: minor", "type", false],
  ])("%j names %s: %s", (frontmatter, name, want) => {
    expect(namesPackage(cs(frontmatter), name)).toBe(want);
  });

  it("looks only at the frontmatter", () => {
    expect(
      namesPackage(
        '---\n"other": patch\n---\n\nAlso affects widgets\n',
        "widgets",
      ),
    ).toBe(false);
  });
});

describe("commentBody", () => {
  it("links each release by its tag", () => {
    const body = commentBody(
      [
        { name: "github.com/acme/tool/ui", version: "0.5.0", tag: "ui/v0.5.0" },
        { name: "@acme/cli", version: "2.0.0", tag: "@acme/cli@2.0.0" },
      ],
      SERVER,
      "<!-- m -->",
    );
    expect(body).toContain(
      "[`@acme/cli@2.0.0`](https://github.com/acme/widgets/releases/tag/@acme/cli@2.0.0)",
    );
    expect(body).toContain(
      "[`github.com/acme/tool/ui@0.5.0`](https://github.com/acme/widgets/releases/tag/ui/v0.5.0)",
    );
    expect(body.endsWith("<!-- m -->")).toBe(true);
  });
});
