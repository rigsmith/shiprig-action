import * as core from "@actions/core";
import { context } from "@actions/github";
import { changelogSection } from "./shiprig.ts";
import { getChangelogEntry } from "./utils.ts";

// "Released in" comments: after a release, each pull request whose changeset
// shipped gets one comment naming the package versions it went out in, as
// release-please and semantic-release do. The pull requests come from the
// changesets the version PR's merge consumed, so a monorepo PR is credited
// only for the packages its changeset named, as the changelog credits it.

export type ReleasedPackage = {
  name: string;
  version: string;
  tag: string;
  // This version's changelog section, for releases that consumed no
  // changesets (versioning.source: commits).
  notes?: string;
  // Its changelog, repository-relative, and its section of a shared one: how
  // a run on a later commit than the release (one started by hand) finds the
  // release commit.
  changelog?: { path: string; section?: string };
};

// The parts of Octokit this uses, so tests can stand one in.
export type CommentOctokit = {
  rest: {
    repos: {
      getCommit(p: {
        owner: string;
        repo: string;
        ref: string;
        per_page: number;
        page: number;
      }): Promise<{
        data: {
          sha?: string;
          parents: { sha: string }[];
          files?: { filename: string; status?: string }[];
        };
      }>;
      getContent(p: {
        owner: string;
        repo: string;
        path: string;
        ref: string;
        mediaType?: { format: string };
      }): Promise<{ data: unknown }>;
      listCommits(p: {
        owner: string;
        repo: string;
        path: string;
        sha: string;
        per_page: number;
        page: number;
      }): Promise<{ data: { sha: string }[] }>;
      listPullRequestsAssociatedWithCommit(p: {
        owner: string;
        repo: string;
        commit_sha: string;
      }): Promise<{ data: { number: number; merged_at: string | null }[] }>;
    };
    issues: {
      listComments(p: {
        owner: string;
        repo: string;
        issue_number: number;
        per_page: number;
        page: number;
      }): Promise<{ data: { body?: string | null }[] }>;
      createComment(p: {
        owner: string;
        repo: string;
        issue_number: number;
        body: string;
      }): Promise<unknown>;
    };
  };
};

const CHANGESET = /(^|\/)\.changeset\/[^/]+\.md$/;

/**
 * Comments on each pull request whose changeset the release at `sha` (the
 * version PR's merge) consumed. A run on a later commit, such as one started
 * by hand after the merge's own run failed, consumed nothing itself; then the
 * release commit is the one that added the released version's changelog
 * entry. Returns the pull requests commented on. Never throws: the release
 * has already gone out, so a failure here is a warning.
 */
export async function commentReleasedPrs({
  octokit,
  sha,
  released,
  serverUrl,
}: {
  octokit: CommentOctokit;
  sha: string;
  released: ReleasedPackage[];
  serverUrl: string;
}): Promise<number[]> {
  const repo = context.repo;
  try {
    let releaseSha = sha;
    let { parent, consumed } = await consumedBy(octokit, sha);
    if (consumed.length === 0) {
      const found = await releaseCommit(octokit, sha, released);
      if (found !== undefined && found !== sha) {
        core.info(
          `${sha.slice(0, 7)} consumed no changesets; reading ${found.slice(0, 7)}, which added the released version's changelog entry.`,
        );
        releaseSha = found;
        ({ parent, consumed } = await consumedBy(octokit, found));
      }
    }
    // pull request -> the released packages it's credited for
    const credited = new Map<number, Set<ReleasedPackage>>();
    const credit = (pr: number, r: ReleasedPackage) => {
      const set = credited.get(pr) ?? new Set();
      set.add(r);
      credited.set(pr, set);
    };
    for (const file of parent ? consumed : []) {
      // One changeset that can't be traced costs only its own attribution.
      try {
        const text = await readAt(octokit, file.filename, parent!);
        const named = released.filter((r) => namesPackage(text, r.name));
        if (named.length === 0) continue;
        const pr = await pullRequestThatAdded(octokit, file.filename, parent!);
        if (pr === undefined) continue;
        for (const r of named) credit(pr, r);
      } catch (err) {
        core.warning(
          `Couldn't find the pull request that added ${file.filename}: ${(err as Error).message}`,
        );
      }
    }
    // When the run's own commit consumed nothing (a release from conventional
    // commits, or a run on a later commit), a package no changeset of the
    // release commit credited gets the pull requests its changelog section
    // references: in a run on a later commit, it may have been released from
    // another commit than the one read above.
    if (!parent || releaseSha !== sha || consumed.length === 0) {
      const done = new Set([...credited.values()].flatMap((set) => [...set]));
      const rest = released.filter((r) => !done.has(r));
      if (rest.length > 0) await creditFromNotes(octokit, rest, credit);
    }
    if (credited.size === 0) {
      core.info(
        consumed.length === 0
          ? "No changesets were consumed and the changelog references no pull requests or commits, so there are none to comment on."
          : "No consumed changeset named a released package, so there are none to comment on.",
      );
      return [];
    }

    const commented: number[] = [];
    for (const [pr, packages] of [...credited].sort((a, b) => a[0] - b[0])) {
      try {
        const versions = [...packages].map((p) => `${p.name}@${p.version}`);
        if (await hasComment(octokit, pr, releaseSha, versions)) continue;
        await octokit.rest.issues.createComment({
          ...repo,
          issue_number: pr,
          body: commentBody(
            [...packages],
            serverUrl,
            releasedMarker(releaseSha, versions),
          ),
        });
        commented.push(pr);
      } catch (err) {
        core.warning(
          `Couldn't comment on #${pr} that it was released: ${(err as Error).message}`,
        );
      }
    }
    if (commented.length > 0) {
      core.info(
        `Commented "released in" on ${commented.map((n) => `#${n}`).join(", ")}.`,
      );
    }
    return commented;
  } catch (err) {
    core.warning(
      `Couldn't comment on the released pull requests: ${(err as Error).message}`,
    );
    return [];
  }
}

// The changesets the commit at `sha` removed, and its first parent. Its
// files come a page at a time; a release in a big monorepo can remove more
// changesets than fit on one.
async function consumedBy(
  octokit: CommentOctokit,
  sha: string,
): Promise<{
  parent: string | undefined;
  consumed: { filename: string; status?: string }[];
}> {
  let parent: string | undefined;
  const files: { filename: string; status?: string }[] = [];
  for (let page = 1; ; page++) {
    const { data } = await octokit.rest.repos.getCommit({
      ...context.repo,
      ref: sha,
      per_page: 100,
      page,
    });
    parent ??= data.parents[0]?.sha;
    files.push(...(data.files ?? []));
    if ((data.files ?? []).length < 100) break;
  }
  const consumed = files.filter(
    (f) =>
      f.status === "removed" &&
      CHANGESET.test(f.filename) &&
      f.filename.split("/").at(-1)?.toLowerCase() !== "readme.md",
  );
  return { parent, consumed };
}

// How far back from the run's commit the release commit is looked for: the
// commits that touched a released package's changelog since its release.
const RELEASE_LOOKBACK = 30;

// The commit that added a released version's changelog entry, up to `sha`:
// walking the changelog's commits newest first, the last one that still has
// the entry. Undefined when no released package says where its changelog is,
// or none can be traced within RELEASE_LOOKBACK commits.
async function releaseCommit(
  octokit: CommentOctokit,
  sha: string,
  released: ReleasedPackage[],
): Promise<string | undefined> {
  for (const r of released) {
    if (!r.changelog) continue;
    const { path, section } = r.changelog;
    try {
      const { data: commits } = await octokit.rest.repos.listCommits({
        ...context.repo,
        path,
        sha,
        per_page: RELEASE_LOOKBACK,
        page: 1,
      });
      let newest: string | undefined;
      let ended = commits.length < RELEASE_LOOKBACK;
      for (const commit of commits) {
        let text: string | undefined;
        try {
          text = changelogSection(
            await readRawAt(octokit, path, commit.sha),
            section,
          );
        } catch (err) {
          // Only a missing file means the entry isn't there yet; any other
          // failure (a rate limit, a 5xx) gives up on this package's search
          // rather than stopping at the wrong commit.
          if ((err as { status?: number }).status !== 404) throw err;
          text = undefined;
        }
        if (text !== undefined && getChangelogEntry(text, r.version).found) {
          newest = commit.sha;
        } else {
          ended = true;
          break;
        }
      }
      if (ended && newest !== undefined) return newest;
    } catch (err) {
      core.warning(
        `Couldn't find the commit that released ${r.name}@${r.version}: ${(err as Error).message}`,
      );
    }
  }
  return undefined;
}

export function commentBody(
  packages: ReleasedPackage[],
  serverUrl: string,
  marker: string,
): string {
  const { owner, repo } = context.repo;
  const lines = [...packages]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(
      (p) =>
        `- [\`${p.name}@${p.version}\`](${serverUrl}/${owner}/${repo}/releases/tag/${encodeURI(p.tag)})`,
    );
  return [
    "🚀 Released in:",
    "",
    ...lines,
    "",
    "<sub>Posted by shiprig-action.</sub>",
    marker,
  ].join("\n");
}

/**
 * Whether a changeset's frontmatter names the package, as a package entry:
 * a quoted name at the start of a line (canon's `"pkg": minor`, shiprig's
 * `"pkg"`), or a bare `pkg: minor` whose value is a bump level. shiprig reads
 * bare `type:` and `scope:` as metadata whatever their value, so those two
 * never name a package unless quoted.
 */
export function namesPackage(changeset: string, name: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(changeset);
  if (!match) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quoted = new RegExp(`^\\s*(["'])${escaped}\\1\\s*(:.*)?$`, "m");
  if (quoted.test(match[1])) return true;
  if (name === "type" || name === "scope") return false;
  const bare = new RegExp(
    `^\\s*${escaped}\\s*:\\s*(major|minor|patch|none)?\\s*$`,
    "m",
  );
  return bare.test(match[1]);
}

const MARKER = "shiprig-action:released";

/**
 * The hidden marker on a "released in" comment: the release commit, then the
 * package versions it names, sorted (`<!-- shiprig-action:released <sha>
 * a@1.0.0 b@2.0.0 -->`). Older comments carry the commit alone.
 */
export function releasedMarker(sha: string, versions: string[]): string {
  return `<!-- ${MARKER} ${[sha, ...[...versions].sort()].join(" ")} -->`;
}

/**
 * Whether a comment already says these package versions were released: it is
 * marked for the same release commit, or it is a "released in" comment that
 * names every one of them, whichever commit it was marked with. The merge's
 * own run and a later run can read the release from different commits (the
 * merge, or the version commit under it), so the commit alone can't tell.
 */
export function alreadyReleasedIn(
  body: string,
  sha: string,
  versions: string[],
): boolean {
  const marker = new RegExp(`<!-- ${MARKER} (\\S+)((?: \\S+)*) -->`).exec(body);
  if (!marker) return false;
  if (marker[1] === sha) return true;
  // The marker's list, and the bullet lines older comments only have.
  const named = new Set([
    ...marker[2].split(" ").filter(Boolean),
    ...[...body.matchAll(/^- \[`([^`]+)`\]\(/gm)].map((m) => m[1]),
  ]);
  return versions.every((v) => named.has(v));
}

// Whether any comment on the pull request already announces these versions,
// on any page: a busy pull request can have more than one page of comments
// before this one.
async function hasComment(
  octokit: CommentOctokit,
  pr: number,
  sha: string,
  versions: string[],
): Promise<boolean> {
  for (let page = 1; ; page++) {
    const { data } = await octokit.rest.issues.listComments({
      ...context.repo,
      issue_number: pr,
      per_page: 100,
      page,
    });
    if (data.some((c) => alreadyReleasedIn(c.body ?? "", sha, versions))) {
      return true;
    }
    if (data.length < 100) return false;
  }
}

async function readAt(
  octokit: CommentOctokit,
  path: string,
  ref: string,
): Promise<string> {
  const { data } = await octokit.rest.repos.getContent({
    ...context.repo,
    path,
    ref,
  });
  const content = (data as { content?: string }).content;
  return content ? Buffer.from(content, "base64").toString("utf8") : "";
}

// A file's text as the raw media type returns it, which, unlike the base64
// `content`, also works for a file over 1 MB (a long-lived changelog).
async function readRawAt(
  octokit: CommentOctokit,
  path: string,
  ref: string,
): Promise<string> {
  const { data } = await octokit.rest.repos.getContent({
    ...context.repo,
    path,
    ref,
    mediaType: { format: "raw" },
  });
  return typeof data === "string" ? data : "";
}

// The merged pull request that added `path`: the oldest commit touching it up
// to `ref`, and the pull request GitHub associates with that commit.
async function pullRequestThatAdded(
  octokit: CommentOctokit,
  path: string,
  ref: string,
): Promise<number | undefined> {
  // Newest first, a page at a time: the adding commit is the last one of all.
  let adding: string | undefined;
  for (let page = 1; ; page++) {
    const { data: commits } = await octokit.rest.repos.listCommits({
      ...context.repo,
      path,
      sha: ref,
      per_page: 100,
      page,
    });
    adding = commits.at(-1)?.sha ?? adding;
    if (commits.length < 100) break;
  }
  if (!adding) return undefined;
  const { data: pulls } =
    await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
      ...context.repo,
      commit_sha: adding,
    });
  return pulls.find((p) => p.merged_at != null)?.number;
}

/**
 * The pull requests and commits a changelog section references:
 * changelog-github's `[#12](…/pull/12)` links and `` [`abc1234`](…) `` commits,
 * and changelog-git's `- abc1234: …` prefixes. Pull request links count only
 * for this repository.
 */
export function referencesIn(notes: string): {
  pullRequests: number[];
  commits: string[];
} {
  const { owner, repo } = context.repo;
  const escaped = `${owner}/${repo}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pullRequests = [
    ...notes.matchAll(new RegExp(`/${escaped}/pull/(\\d+)`, "g")),
  ].map((m) => Number(m[1]));
  const commits = [
    ...notes.matchAll(/\[`([0-9a-f]{7,40})`\]/g),
    ...notes.matchAll(/^\s*-\s+([0-9a-f]{7,40}):\s/gm),
  ].map((m) => m[1]);
  return {
    pullRequests: [...new Set(pullRequests)],
    commits: [...new Set(commits)],
  };
}

// Credits each released package's pull requests from its changelog section:
// the ones it links, and the merged pull requests of the commits it names.
// One reference that can't be looked up costs only itself. A commit named in
// several packages' sections is looked up once.
async function creditFromNotes(
  octokit: CommentOctokit,
  released: ReleasedPackage[],
  credit: (pr: number, r: ReleasedPackage) => void,
): Promise<void> {
  // Answers only: a lookup that failed is tried again for the next package.
  const prOfCommit = new Map<string, number | undefined>();
  const lookUp = async (
    commit: string,
  ): Promise<{ pr: number | undefined } | undefined> => {
    try {
      const { data: full } = await octokit.rest.repos.getCommit({
        ...context.repo,
        ref: commit,
        per_page: 1,
        page: 1,
      });
      const sha = full.sha ?? commit;
      const { data: pulls } =
        await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
          ...context.repo,
          commit_sha: sha,
        });
      return { pr: pulls.find((p) => p.merged_at != null)?.number };
    } catch (err) {
      core.warning(
        `Couldn't find the pull request for commit ${commit}: ${(err as Error).message}`,
      );
      return undefined;
    }
  };
  for (const r of released) {
    if (!r.notes) continue;
    const { pullRequests, commits } = referencesIn(r.notes);
    for (const pr of pullRequests) credit(pr, r);
    if (pullRequests.length > 0) continue; // the links already name them
    for (const commit of commits) {
      if (!prOfCommit.has(commit)) {
        const found = await lookUp(commit);
        if (found) prOfCommit.set(commit, found.pr);
      }
      const pr = prOfCommit.get(commit);
      if (pr !== undefined) credit(pr, r);
    }
  }
}
