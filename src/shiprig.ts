// Everything shiprig-specific lives here: the rest of the action is upstream
// changesets/action, and keeping the seams in one module keeps the diff
// against it small enough to go on merging upstream fixes (docs/DESIGN.md).
//
// Each function stands in for an npm-only upstream dependency:
//   listPackages     → @manypkg/get-packages   (`shiprig packages list --json`)
//   readReleasePlan  → @changesets/read + assembleReleasePlan (`shiprig status --output`)
//   readPreState     → @changesets/pre         (.changeset/pre.json)
//   execShiprig      → execChangesetsCli       (`shiprig <verb>`)

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as core from "@actions/core";
import {
  exec,
  getExecOutput,
  type ExecOptions as ActionsExecOptions,
  type ExecOutput,
} from "@actions/exec";
import { parse as parseYaml } from "yaml";

const execFileAsync = promisify(execFile);

/**
 * The first shiprig release with every contract this action relies on: the
 * split publish flow (publish-plan, pack, publish --from-pack-dir), the
 * branch-scoped `--since` previews pr-status uses, and a `--version` a script
 * can read.
 */
export const MIN_SHIPRIG_VERSION = "1.21.0";

/**
 * The first shiprig with `shiprig forge-release`, which makes the GitHub
 * releases after a publish. Older ones get the action's own per-package
 * releases instead.
 */
export const FORGE_RELEASE_SHIPRIG_VERSION = "1.27.0";

/** The first shiprig that reads SHIPRIG_CONFIG / SHIPRIG_CONFIG_DEFAULT. */
export const MIN_SHIPRIG_CONFIG_VERSION = "1.30.0";

/** The shiprig binary: $SHIPRIG_BIN when set, else `shiprig` on PATH. */
export function shiprigBin(): string {
  return process.env.SHIPRIG_BIN || "shiprig";
}

interface ExecOptions extends Omit<ActionsExecOptions, "env"> {
  env?: Record<string, string | undefined>;
}

export function execShiprig(args: string[], options?: ExecOptions) {
  return exec(shiprigBin(), args, options as ActionsExecOptions);
}

export function getExecOutputShiprig(
  args: string[],
  options?: ExecOptions,
): Promise<ExecOutput> {
  return getExecOutput(shiprigBin(), args, options as ActionsExecOptions);
}

/**
 * The `shiprig-config` input as the JSON shiprig takes in SHIPRIG_CONFIG. Text
 * that starts with `{` is JSON(C) and goes through as written, for shiprig to
 * parse (comments and all); anything else is read as YAML and must be a
 * mapping. Blank means no input.
 */
export function configInputToJson(
  text: string | undefined,
): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) return trimmed;
  let value: unknown;
  try {
    value = parseYaml(trimmed);
  } catch (err) {
    throw new Error(`The 'shiprig-config' input is not valid JSON or YAML`, {
      cause: err,
    });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `The 'shiprig-config' input must be a mapping of shiprig settings, like shiprig.jsonc`,
    );
  }
  return JSON.stringify(value);
}

/**
 * Hands shiprig its settings through the environment, so the action's own
 * shiprig calls and the version and publish scripts all see the same config.
 *
 * The `shiprig-config` input has shiprig.jsonc's shape: release settings at
 * the top level, changeset settings under `changeset`. It goes in
 * SHIPRIG_CONFIG, and shiprig refuses each half beside a repo config of the
 * same kind. A shiprig older than MIN_SHIPRIG_CONFIG_VERSION would ignore it
 * without a word, so it fails here first; then `shiprig config path --json`
 * is asked, which fails on that conflict or a value it can't parse. A source
 * build has no version to compare, and the probe alone tells: an older one
 * has no --json.
 * SHIPRIG_CONFIG_DEFAULT is `{}` either way: shiprig's defaults, used only
 * where neither the repo nor the input has a config of that kind, so an
 * unconfigured repo still releases, as does one given only release settings.
 */
export async function applyShiprigConfig(
  input: string | undefined,
  cwd: string,
): Promise<void> {
  const json = configInputToJson(input);
  process.env.SHIPRIG_CONFIG_DEFAULT ??= "{}";
  if (json === undefined) return;
  if (process.env.SHIPRIG_CONFIG) {
    throw new Error(
      "Both the 'shiprig-config' input and a SHIPRIG_CONFIG environment variable are set: use one.",
    );
  }
  const tooOld = (found: string) =>
    new Error(
      `The 'shiprig-config' input needs shiprig ${MIN_SHIPRIG_CONFIG_VERSION} or later, which reads SHIPRIG_CONFIG; ` +
        `found ${found}, which would ignore it. Install a newer shiprig, or move the settings into the repo.`,
    );
  const version = await shiprigVersion();
  if (
    !version.startsWith("source build") &&
    !atLeast(version, MIN_SHIPRIG_CONFIG_VERSION)
  ) {
    throw tooOld(
      SEMVER.test(version) ? `shiprig ${version}` : "an older shiprig",
    );
  }
  process.env.SHIPRIG_CONFIG = json;
  const probe = await getExecOutputShiprig(["config", "path", "--json"], {
    cwd,
    ignoreReturnCode: true,
    silent: true,
  });
  const output = probe.stderr || probe.stdout;
  if (probe.exitCode !== 0) {
    if (/unknown flag/i.test(output))
      throw tooOld(`a source build (${version})`);
    throw new Error(`shiprig refused the 'shiprig-config' input:\n${output}`);
  }
  let origins: unknown;
  try {
    origins = JSON.parse(probe.stdout);
  } catch {
    origins = undefined;
  }
  if (
    typeof origins !== "object" ||
    origins === null ||
    !("changeset" in origins) ||
    !("release" in origins)
  ) {
    throw tooOld(
      `a shiprig (${version}) whose \`config path --json\` isn't the origins object`,
    );
  }
}

/** One package as `shiprig packages list --json` reports it, paths made absolute. */
export type ShiprigPackage = {
  name: string;
  ecosystem: string;
  /** Absolute package directory. */
  dir: string;
  version: string;
  nextVersion?: string;
  bump?: string;
  private: boolean;
  ignored: boolean;
  /** Absolute path of the CHANGELOG.md its notes go to. */
  changelog: string;
  /** Set when the changelog is shared (a stackspace root): the section title. */
  changelogSection?: string;
};

type PackagesJson = {
  packages: (Omit<ShiprigPackage, "dir" | "changelog"> & {
    dir: string;
    changelog: string;
  })[];
};

let checked: Promise<void> | undefined;

/** How long `shiprig --version` gets before the check gives up on it; a
 * test shortens it. */
export const versionCheck = { timeoutMs: 30_000 };

/**
 * Fails unless shiprig is MIN_SHIPRIG_VERSION or later, once per run.
 * `shiprig --version` prints the bare version when piped (1.21.0 on); an
 * older shiprig prints its banner there, which reads as too old. A source
 * build has no version and passes with a warning, but only when the command
 * succeeded. The command is killed after versionCheck.timeoutMs, so a
 * shiprig that hangs fails the check rather than the whole job.
 */
export function requireShiprig(): Promise<void> {
  checked ??= (async () => {
    let version: string;
    try {
      version = await shiprigVersion();
    } catch (err) {
      // Not found, killed by the timeout, or a non-zero exit.
      throw tooOld("Running `shiprig --version`", err);
    }
    if (version.startsWith("source build")) {
      core.warning(
        `shiprig is a source build (${version}); assuming it has what shiprig-action ${MIN_SHIPRIG_VERSION} needs.`,
      );
      return;
    }
    if (!atLeast(version, MIN_SHIPRIG_VERSION)) {
      const found = SEMVER.test(version)
        ? `shiprig ${version}`
        : "an older shiprig (its --version isn't a bare version)";
      throw new Error(
        `shiprig-action needs shiprig ${MIN_SHIPRIG_VERSION} or later on PATH (or at $SHIPRIG_BIN); found ${found}. ` +
          `Install: https://rigsmith.dev/guide/install`,
      );
    }
  })();
  return checked;
}

const versions = new Map<string, Promise<string>>();

/**
 * What `shiprig --version` prints, trimmed, once per binary. Rejects when it
 * can't run, exits non-zero or outlasts versionCheck.timeoutMs.
 */
export function shiprigVersion(): Promise<string> {
  const bin = shiprigBin();
  let version = versions.get(bin);
  if (!version) {
    version = execFileAsync(bin, ["--version"], {
      timeout: versionCheck.timeoutMs,
      encoding: "utf8",
    }).then(({ stdout }) => stdout.trim());
    versions.set(bin, version);
  }
  return version;
}

/**
 * Whether the shiprig here has `shiprig forge-release`: a release at
 * FORGE_RELEASE_SHIPRIG_VERSION or later, or a source build (which has no
 * version to compare) whose `forge-release --help` succeeds. One whose
 * version can't be read hasn't.
 */
export async function hasForgeRelease(): Promise<boolean> {
  let version: string;
  try {
    version = await shiprigVersion();
  } catch {
    return false;
  }
  if (!version.startsWith("source build")) {
    return atLeast(version, FORGE_RELEASE_SHIPRIG_VERSION);
  }
  try {
    await execFileAsync(shiprigBin(), ["forge-release", "--help"], {
      timeout: versionCheck.timeoutMs,
      encoding: "utf8",
    });
    return true;
  } catch {
    return false;
  }
}

/** For tests: forget the cached check. */
export function resetShiprigCheck() {
  checked = undefined;
  versions.clear();
}

/** One release as `shiprig forge-release --json` reports it. */
export type ForgeRelease = {
  tag: string;
  name: string;
  packages: string[];
  action: "created" | "exists" | "would-create";
  url?: string;
  latest: boolean;
  prerelease: boolean;
};

type ForgeReleaseJson = {
  mode?: string;
  dryRun?: boolean;
  releases?: ForgeRelease[];
  message?: string;
};

/**
 * `shiprig forge-release --json`: the GitHub release(s) for the packages
 * tagged at HEAD, under `forgeRelease` in .changeset/config.json (one per
 * package, or one combined). Existing releases come back as `exists`. Its
 * progress goes to the log; a non-zero exit, or JSON it can't read, throws
 * with shiprig's message, carrying the releases it reported before failing.
 * In combined mode it looks the combined tag up on origin and, on a real run,
 * pushes it with `git push`, so callers pass `gitEnv` (GitHub.gitPushEnv) to
 * give git the token in a checkout with no git credentials; only this process
 * gets it.
 */
export async function forgeRelease(
  cwd: string,
  {
    token,
    dryRun = false,
    gitEnv = {},
  }: { token: string; dryRun?: boolean; gitEnv?: Record<string, string> },
): Promise<{ mode?: string; releases: ForgeRelease[]; message?: string }> {
  const args = ["forge-release", "--json"];
  if (dryRun) args.push("--dry-run");
  const out = await getExecOutputShiprig(args, {
    cwd,
    ignoreReturnCode: true,
    // stdout is only the JSON, so only stderr's progress is shown.
    silent: true,
    listeners: { stderr: (data) => process.stderr.write(data) },
    env: { ...process.env, ...gitEnv, GH_TOKEN: token, GITHUB_TOKEN: token },
  });
  let json: ForgeReleaseJson | undefined;
  try {
    const parsed: unknown = JSON.parse(out.stdout);
    if (typeof parsed === "object" && parsed !== null) {
      json = parsed as ForgeReleaseJson;
    }
  } catch {
    // Read as no JSON below.
  }
  const releases = Array.isArray(json?.releases) ? json.releases : [];
  if (out.exitCode !== 0 || json === undefined) {
    throw new ForgeReleaseError(
      `\`shiprig forge-release\` failed${
        out.exitCode !== 0 ? ` (exit code ${out.exitCode})` : ""
      }: ${json?.message || out.stderr.trim() || "it printed no JSON the action can read"}`,
      releases,
    );
  }
  return { mode: json.mode, releases, message: json.message };
}

/** A failed `shiprig forge-release`, with what it made before failing. */
export class ForgeReleaseError extends Error {
  readonly releases: ForgeRelease[];
  constructor(message: string, releases: ForgeRelease[]) {
    super(message);
    this.releases = releases;
  }
}

/**
 * A semver version, strictly: no leading zeros, no empty prerelease or build
 * part. Anything else fails the check rather than being read generously.
 */
// Exported so the published schema can be held to the same pattern.
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Whether version is strict semver (see SEMVER). */
export function isSemver(version: string): boolean {
  return SEMVER.test(version);
}

/**
 * Whether version (x.y.z, maybe with a prerelease) is at least min (x.y.z).
 * A prerelease of min counts as below it, as semver orders them.
 */
export function atLeast(version: string, min: string): boolean {
  const m = SEMVER.exec(version);
  if (!m) return false;
  const have = [Number(m[1]), Number(m[2]), Number(m[3])];
  const want = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (have[i] !== want[i]) return have[i] > want[i];
  }
  return m[4] === undefined;
}

function tooOld(what: string, err: unknown): Error {
  return new Error(
    `${what} failed. shiprig-action needs shiprig ${MIN_SHIPRIG_VERSION} or later on PATH ` +
      `(or at $SHIPRIG_BIN); an older shiprig lacks this command. ` +
      `Install: https://rigsmith.dev/guide/install`,
    { cause: err },
  );
}

/**
 * Every discovered package, in every ecosystem, as shiprig sees it. Discovery
 * is shiprig's (ecosystem adapters, overlays, ignore and private handling), so
 * this stands in for upstream's npm-only workspace lookup. A private or
 * ignored package with no version (an experiment folder's package.json) is
 * left out: it never releases, and everything that reads this list needs a
 * version.
 */
export async function listPackages(cwd: string): Promise<ShiprigPackage[]> {
  let output: ExecOutput;
  try {
    output = await getExecOutputShiprig(["packages", "list", "--json"], {
      cwd,
      silent: true,
    });
  } catch (err) {
    throw tooOld("`shiprig packages list --json`", err);
  }
  let parsed: PackagesJson;
  try {
    parsed = JSON.parse(output.stdout);
  } catch (err) {
    throw new Error(
      `\`shiprig packages list --json\` printed something other than JSON:\n${output.stdout}`,
      { cause: err },
    );
  }
  // Fail closed on a record the rest of the action can't use: a blank name or
  // version would otherwise turn into a release title, a PR body heading or a
  // tag lookup that quietly names nothing.
  if (!Array.isArray(parsed?.packages)) {
    throw new Error(
      `\`shiprig packages list --json\` has no "packages" list:\n${output.stdout}`,
    );
  }
  const packages = parsed.packages.filter((p) => {
    for (const field of ["name", "ecosystem", "dir", "changelog"] as const) {
      if (typeof p?.[field] !== "string" || p[field].trim() === "") {
        throw new Error(
          `\`shiprig packages list --json\` reported a package with no ${field}: ${JSON.stringify(p)}`,
        );
      }
    }
    for (const field of ["private", "ignored"] as const) {
      if (typeof p?.[field] !== "boolean") {
        throw new Error(
          `\`shiprig packages list --json\` reported a package whose ${field} isn't true or false: ${JSON.stringify(p)}`,
        );
      }
    }
    if (typeof p.version === "string" && p.version.trim() !== "") return true;
    // shiprig reports a versionless package with version "".
    if (p.private || p.ignored) return false;
    throw new Error(
      `\`shiprig packages list --json\` reported a package with no version: ${JSON.stringify(p)}`,
    );
  });
  const root = await workspaceRoot(cwd);
  return packages.map((p) => ({
    ...p,
    dir: path.resolve(root, p.dir),
    changelog: path.resolve(root, p.changelog),
  }));
}

/**
 * The changelog text holding pkg's entries, or undefined when there is no
 * changelog (changelogs disabled). For a shared file (a stackspace root, one
 * `# <title>` section per package) it is only pkg's section, so a version that
 * two packages share can't pick up the other one's entry.
 */
export async function readChangelog(
  pkg: ShiprigPackage,
): Promise<string | undefined> {
  let text: string;
  try {
    text = await fs.readFile(pkg.changelog, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return changelogSection(text, pkg.changelogSection);
}

/**
 * A changelog's text, or with `section` only that `# <section>` part of a
 * shared one; undefined when it has no such section.
 */
export function changelogSection(
  text: string,
  section: string | undefined,
): string | undefined {
  if (!section) return text;
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trimEnd() === `# ${section}`);
  if (start < 0) return undefined;
  const end = lines.findIndex((line, i) => i > start && /^# /.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

/**
 * The tags a publish would create now: `shiprig tag --dry-run`, which reads
 * the local tags and reaches no registry. Undefined when the command fails
 * or prints nothing it can read, so a caller can tell "nothing to tag" from
 * "couldn't tell".
 */
export async function plannedTags(cwd: string): Promise<string[] | undefined> {
  const out = await getExecOutputShiprig(["tag", "--dry-run"], {
    cwd,
    ignoreReturnCode: true,
    silent: true,
    // Never write events: this run creates nothing.
    env: { ...process.env, CHANGESETS_OUTPUT: "" },
  });
  if (out.exitCode !== 0) return undefined;
  const tags = [...out.stdout.matchAll(/^would tag (\S+)$/gim)].map(
    (m) => m[1],
  );
  // "N tag(s)" with no "would tag" lines: the format changed under us.
  const count = /^(\d+) tag\(s\)/m.exec(out.stdout);
  if (!count || Number(count[1]) !== tags.length) return undefined;
  return tags;
}

/**
 * shiprig's effective changeset config, `shiprig config show --json`: parsed
 * as shiprig parses it (comments and trailing commas allowed), from whichever
 * location it resolves, defaults applied. Undefined when shiprig can't read
 * it, so a caller can tell "unknown" from any setting.
 */
export async function readShiprigConfig(
  cwd: string,
): Promise<Record<string, unknown> | undefined> {
  const out = await getExecOutputShiprig(["config", "show", "--json"], {
    cwd,
    ignoreReturnCode: true,
    silent: true,
  });
  if (out.exitCode !== 0) return undefined;
  try {
    const config = JSON.parse(out.stdout);
    return typeof config === "object" && config !== null ? config : undefined;
  } catch {
    return undefined;
  }
}

/** The bump type the action shows for a first release, which bumps nothing. */
export const FIRST_RELEASE = "first release";

/** A release in the plan `shiprig status --output` writes. */
export type PlannedRelease = {
  name: string;
  type: string;
  newVersion: string;
  // The packages that must be versioned together (shiprig 1.22.0 on): the
  // group's first member.
  group?: string;
};

/**
 * What would release now: the plan `shiprig status --output` writes. Empty
 * means nothing is pending (status exits 0 then, as `changeset status` does);
 * a non-zero exit is a real failure, or the gate (a package changed with no
 * changeset), and is thrown.
 */
export async function readReleasePlan(
  cwd: string,
  { since }: { since?: string } = {},
): Promise<PlannedRelease[]> {
  const planPath = path.join(
    process.env.RUNNER_TEMP ?? (await fs.realpath(os.tmpdir())),
    `shiprig-plan-${randomUUID()}.json`,
  );
  // --since: only the changesets added after that ref, as `changeset status
  // --since` (a PR's own, for pr-status).
  const args = ["status", "--output", planPath];
  if (since) args.push("--since", since);
  const status = await getExecOutputShiprig(args, {
    cwd,
    ignoreReturnCode: true,
    silent: true,
  });
  if (status.exitCode !== 0) {
    const output = status.stderr || status.stdout;
    // Only a shiprig too old for SHIPRIG_CONFIG_DEFAULT still says this.
    const hint = output.includes("not set up here yet")
      ? "\nThis shiprig needs a config in the repo: run `shiprig init`, or install " +
        `shiprig ${MIN_SHIPRIG_CONFIG_VERSION} or later, which runs on its defaults without one.`
      : "";
    throw new Error(
      `\`shiprig status\` exited with code ${status.exitCode}:\n${output}${hint}`,
    );
  }
  let raw: string;
  try {
    raw = await fs.readFile(planPath, "utf8");
  } catch (err) {
    // No plan at all: commit mode with nothing since the last release prints
    // a message instead of writing one.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  } finally {
    await fs.rm(planPath, { force: true });
  }
  return (JSON.parse(raw) as { releases?: PlannedRelease[] }).releases ?? [];
}

/**
 * Whether any changeset file is waiting (README.md aside), even one that
 * releases nothing: upstream's "has-changesets" output and its "all
 * changesets are empty" case both count files, not releases. That's the top of
 * .changeset/, plus .changeset/pre/ once `pre exit` has run: those are the
 * changesets the stable release graduates (upstream counts them in exit mode
 * and leaves them out in pre mode, where they're already released).
 */
export async function hasChangesetFiles(cwd: string): Promise<boolean> {
  const dir = path.join(await workspaceRoot(cwd), ".changeset");
  if (await hasMarkdown(dir)) return true;
  return (
    (await readPreState(cwd))?.mode === "exit" &&
    (await hasMarkdown(path.join(dir, "pre")))
  );
}

async function hasMarkdown(dir: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return false;
  }
  return entries.some(
    (name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md",
  );
}

/**
 * Prerelease mode, from .changeset/pre.json (the v3 shape: mode and tag).
 * Only a missing file means "not in prerelease". A file that can't be read or
 * parsed, or has no valid mode and string tag, is an error rather than a
 * silent normal release or an "(undefined)" PR title.
 */
export async function readPreState(
  cwd: string,
): Promise<{ mode: "pre" | "exit"; tag: string } | undefined> {
  const file = path.join(await workspaceRoot(cwd), ".changeset", "pre.json");
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read ${file}`, { cause: err });
  }
  let pre: unknown;
  try {
    pre = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file} is not valid JSON`, { cause: err });
  }
  if (
    typeof pre !== "object" ||
    pre === null ||
    !("mode" in pre) ||
    (pre.mode !== "pre" && pre.mode !== "exit") ||
    !("tag" in pre) ||
    typeof pre.tag !== "string" ||
    pre.tag.trim() === ""
  ) {
    throw new Error(
      `${file} is not a valid prerelease state: expected { "mode": "pre" | "exit", "tag": "<tag>" }`,
    );
  }
  return { mode: pre.mode, tag: pre.tag };
}

/**
 * The workspace root shiprig reports paths against: the nearest directory
 * holding .changeset/, else the git root, else cwd (shiprig's FindRoot).
 */
export async function workspaceRoot(cwd: string): Promise<string> {
  let dir = path.resolve(cwd);
  for (;;) {
    try {
      if ((await fs.stat(path.join(dir, ".changeset"))).isDirectory())
        return dir;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const out = await getExecOutput("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    silent: true,
    ignoreReturnCode: true,
  });
  return out.exitCode === 0 ? out.stdout.trim() : cwd;
}
