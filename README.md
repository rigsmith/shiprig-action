# shiprig release

A GitHub Action that automates releases with [shiprig](https://rigsmith.dev), in
any ecosystem shiprig supports (npm, .NET, Go, Rust and more), from
[changesets](https://changesets.dev) and/or conventional commits.

It's a fork of [changesets/action](https://github.com/changesets/action) with the
same flow:

1. While releases are pending, it keeps a **version PR** open (branch
   `changeset-release/<base>`) that bumps versions and writes changelogs, and
   updates it as more changes land.
2. When that PR merges, it **publishes**, pushes the **git tags**, and makes the
   **GitHub releases** with `shiprig forge-release`: one per package by default,
   using its changelog entry as the release notes, or one combined release per
   version (see [GitHub releases](#github-releases)).

What differs is behind it: the Changesets CLI only knows npm, while shiprig
versions, publishes and tags every ecosystem it discovers, and can take the
release from conventional commits instead of, or as well as, changeset files.

## Requirements

- **shiprig ≥ 1.21.0** on `PATH` in the job (or at `$SHIPRIG_BIN`). The action
  doesn't install it; see [Installing shiprig](#installing-shiprig). It checks
  the version before doing anything, and an older shiprig fails with the
  minimum named. GitHub releases come from `shiprig forge-release`, in shiprig
  1.27.0 and later; with an older shiprig the action creates one release per
  package itself, and warns. Running without a shiprig config, and the
  `shiprig-config` input, need shiprig 1.30.0 or later. NuGet trusted publishing with `nuget-user`
  needs shiprig 1.31.0 (see [nuget.org](#nuget)).
- A shiprig config is optional. shiprig reads one from `.changeset/config.json`
  or anywhere else it looks (a root `changerig.json`, or a `changeset` key in
  `shiprig.jsonc` or `.rig.json`), or the workflow can pass the settings (see
  [shiprig settings in the workflow](#shiprig-settings-in-the-workflow)). With
  neither, shiprig runs on its defaults: changeset files, plain changelogs.
  shiprig before 1.30.0 stops with "not set up here yet" instead; give that
  one a config with `shiprig init`.
- The repository checked out with enough history for shiprig to find its last
  release tags (`fetch-depth: 0` is simplest).
- [Job permissions][job-permissions]:
  - `contents: write`: to commit version changes and push tags
  - `pull-requests: write`: to open and update the version PR
  - `id-token: write`: for trusted publishing (OIDC) to npm and nuget.org
- In your repository settings, under `Actions > General`, enable **Allow GitHub
  Actions to create and approve pull requests**.

## Usage

<a id="with-publishing"></a>

### A version PR, publishing when it merges

The shortest working setup: a version PR while releases are pending, and a
publish to npm and nuget.org with trusted publishing when it merges, with no
registry tokens stored anywhere.

```yaml
name: Release

on:
  push:
    branches: [main]
  workflow_dispatch: # publish by hand: a first release, or a retry

concurrency: ${{ github.workflow }}-${{ github.ref }}

permissions:
  contents: write # version commits, tags, GitHub releases
  pull-requests: write # the version PR
  id-token: write # trusted publishing to npm and nuget.org

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0

      # Node 24 ships the npm (11.5.1 or later) that trusted publishing needs.
      - uses: actions/setup-node@v6
        with:
          node-version: 24

      - name: Install shiprig
        run: npm install -g @rigsmith/shiprig@1.31.0

      - uses: rigsmith/shiprig-action@v0
        with:
          publish-script: shiprig publish --yes
          nuget-user: ${{ secrets.NUGET_USER }} # only if you publish to nuget.org
```

Each registry's trusted publisher has to name this repository and this
workflow file (`release.yml` here), so keep the file's name once it's set up.

**npm.** On the package's settings page, add a trusted publisher for GitHub
Actions with the repository and the workflow file. Trusted publishing signs
provenance, which npm only accepts from **GitHub-hosted** runners: on a
self-hosted runner (which includes services like Blacksmith) the publish fails
with `E422`. To publish with a token instead, pass `NPM_TOKEN` in the step's
`env`.

<a id="nuget"></a>

**nuget.org.** shiprig does NuGet trusted publishing itself, so the workflow
needs no NuGet login step (no `NuGet/login`), no API key secret, and no
`dotnet.auth` in `.changeset/config.json`. When a .NET package is due to
publish, shiprig trades the job's OIDC token for a NuGet API key that lasts an
hour, and pushes with it; a run with nothing .NET to publish never asks for
one. Set it up once:

- On nuget.org, under your account's **Trusted Publishing**, add a GitHub
  Actions policy that names the repository owner, the repository and the
  workflow file (`release.yml`).
- Store the nuget.org account the policy belongs to (your user name, or the
  organization's) as a secret and pass it as `nuget-user`, as above. The action
  sets it as `NUGET_USER` for shiprig. You can set `NUGET_USER` in the step's
  `env` instead; an empty `nuget-user` leaves that one alone, and a
  `dotnet.user` in `.changeset/config.json` wins over both.
- Give the job `id-token: write`, and use shiprig 1.31.0 or later.

With no `dotnet.packageSource`, packages are pushed to nuget.org's v3 URL,
`https://api.nuget.org/v3/index.json`; set `packageSource` only for another
feed. A project with `<IsPackable>false</IsPackable>` (set in the project or a
`Directory.Build.props` it inherits; test projects default to false) is not
released: it isn't versioned, packed or pushed. `ubuntu-latest` has a .NET
SDK; add `actions/setup-dotnet` before the action when `global.json` pins
another.

A `dotnet.auth` in `.changeset/config.json` wins over trusted publishing, and
so does `"oidc": "off"` under `dotnet`, which makes shiprig read
`NUGET_API_KEY`. Neither is needed for nuget.org; they're for feeds without
trusted publishing, such as GitHub Packages or Azure Artifacts.

Leave out `publish-script` to only manage the version PR, and publish some
other way.

The action sets `CHANGESETS_OUTPUT` to a file before running `publish-script`.
`shiprig publish` writes an event there for each git tag it creates, and the
action reads them back to push exactly those tags. A custom script needs to run
`shiprig publish` (or `shiprig tag`) somewhere, or the action won't know what was
released. A tag the script already pushed itself is left as it is; a tag the
action can't push fails the run, since nothing would release it.

<a id="github-releases"></a>

**GitHub releases.** Once the tags are pushed, the action runs
`shiprig forge-release --json` with its `github-token`, and logs each release
it created or found already there, with its URL. shiprig makes the releases for
the packages whose tag points at the release commit (exactly what the publish
just tagged), following `forgeRelease` in `.changeset/config.json`. The default,
`"mode": "per-package"`, is one release per package, tagged `name@version`, with
its changelog entry as the notes. `"mode": "combined"` makes one release per
version instead, its tag and title from templates, marked latest, with each
package's entry under its own heading. Pair it with a changesets `fixed` group so
the packages share the version the templates use:

```jsonc
// .changeset/config.json
{
  "fixed": [["@acme/core", "@acme/cli"]],
  "forgeRelease": {
    "mode": "combined",
    "name": "Acme ${version}",
    "tag": "v${version}",
  },
}
```

In combined mode shiprig creates and pushes the `v${version}` tag itself with
`git push` if it isn't there yet; the per-package tags are pushed as before. The
action gives that one `forge-release` process its `github-token` for the push
(as an `http.extraheader` in git's environment, masked in the log and never
written to `.git/config`), so a checkout with `persist-credentials: false`
keeps working. A dry run gets the token too, because shiprig looks the
combined tag up on `origin`, which a private repository refuses without
credentials; a dry run pushes nothing. A release that already exists is left as it is, so a re-run
is safe. If `forge-release` fails, the run fails with shiprig's message, after
logging any release it made first. `dry-run: true` runs
`shiprig forge-release --dry-run --json` and logs what it would create; it reads
the tags at the release commit, which a dry run doesn't create, so before a real
publish it usually has nothing to show yet. With a shiprig older than 1.27.0 the
action falls back to creating one release per tag itself, ignoring
`forgeRelease`, and warns you to upgrade. All of this is with
`release-notes-fallback: error`, the default; `generate` and `skip` keep the
action's own releases (see below). A tag several packages share
(`"tagTemplate": "v${version}"`) is pushed once and, in the action's own
releases, gets one release with a `## <name>@<version>` section per package.

**Missing changelog entries.** Each GitHub release takes its notes from the
package's `CHANGELOG.md` entry for the version. Before running `publish-script`,
the action asks `shiprig tag --dry-run` which tags the publish would create and
checks each of those packages' changelogs. If one has no `## <version>` entry,
the run fails there, naming every such package, with nothing published. A
package with no changelog file gets no release and isn't checked. If the
action can't read which tags would be created, it can't check either, so the
run fails there too.
`release-notes-fallback` changes that: `generate` creates those releases with
notes GitHub generates from the merged pull requests, and `skip` creates none.
Either one warns instead of failing. `shiprig forge-release` is used only with
`error` (the default): with `generate` or `skip` the action keeps creating one
release per tag itself, as above, whatever the shiprig version, and says so
in the log. Combined releases need `error`, so `forgeRelease.mode: "combined"`
with `generate` or `skip` fails before publishing. A package that gets no GitHub
release isn't named in the "released in" comments. For a tag several packages
share, `skip` leaves a package with no entry out of that tag's one release and
out of its comments; the tag's other packages keep both.

**"Released in" comments.** Once a release's tags are pushed, each pull request
whose changeset shipped gets one comment naming the package versions it went
out in, linked to their releases:

> 🚀 Released in:
>
> - [`widgets@1.2.0`](#)

The pull requests come from the changesets the version PR's merge consumed, so
in a monorepo a pull request is credited only for the packages its changeset
named. A release from conventional commits consumes no changesets; there the
pull requests are the ones each package's changelog section references
(`changelog-github` links them, `changelog-git` names their commits), and the
default changelog references none. Re-runs don't comment twice, and a comment that fails only warns: the
release has already gone out. The changesets are read from the version PR's
merge commit. A run on a later commit (one started by hand after the merge's
own run failed, say) reads the commit that added the released version's
changelog entry instead, so it comments the same way; a package that commit's
changesets don't name is credited from its changelog section, as a release
from commits is. A pull request that already has a "released in" comment for
the same package versions isn't commented on again, whichever run posted it. It needs Pull requests (write) on the token, as
the workflow above has. Turn it off with `comment-released-prs: false` (or
`commentReleasedPrs` in `shiprig-action.jsonc`).

**Holding the version PR.** Add the `release:hold` label to the version PR and
runs leave its branch alone, so it can be edited by hand; remove the label and
the next run rebuilds it. `hold-label` (or `holdLabel` in
`shiprig-action.jsonc`) names a different label.

**Releasing at an exact version.** `releaseAs` in `shiprig-action.jsonc` maps
a package to the version it should release at, as release-please's
`release-as` does:

```jsonc
{ "releaseAs": { "my-lib": "2.0.0" } }
```

The version PR then carries that version (`shiprig version --release-as`). It
applies while the package is releasing (a changeset or commit releases it) and
is below the version; once the package reaches it, the entry is skipped, so it
can stay in the file until you tidy it. A prerelease sets its own suffix, so
it waits for a normal release. It's file-only, and a custom `version-script`
can't take it (pass `--release-as` to shiprig in the script instead).

**A first release at the version on disk.** A package that has never been
released, already at the version it should first release at (`0.1.0` in its
manifest), takes a `releaseAs` entry naming that same version:

```jsonc
{ "releaseAs": { "my-lib": "0.1.0" } }
```

With no changesets at all, the action still opens a version PR,
`chore: release 0.1.0`. In it, `shiprig version --release-as my-lib=0.1.0`
writes the changelog entry without bumping anything. Merging it publishes
0.1.0. The action counts the version as unreleased while the package's
changelog has no entry for it and its tag doesn't exist. After the version
PR, the entry is there, so the merge publishes rather than versioning again,
and the `releaseAs` entry can stay. shiprig itself refuses a version that's
already on the registry or tagged. `"changelog": false` doesn't change this:
shiprig still writes the changelog entry (it reads `false` as the default
format). If shiprig can't read its config, the action warns and doesn't treat
the entry as a first release. This needs a shiprig release that supports
`--release-as` at the current version.

**A version PR per release group.** `separate-pull-requests: true` (or
`separatePullRequests` in `shiprig-action.jsonc`) opens a version PR for each
group of packages that has to be versioned together, instead of one for
everything, so an app and a library can release on their own schedules, as
release-please's `separate-pull-requests` does. Packages share a group when
one changeset names both, when one depends on the other in the release, when
they're in a fixed or linked group, or when they share a version file; each
group's branch is `changeset-release/<base>/<group>`, named after its
alphabetically first package (`@acme/lib` becomes `acme-lib`). Merging any of
them publishes. A group's PR is closed once nothing in it is pending, unless
it's held. It needs shiprig 1.22.0 (whose `status --output` reports the
groups), and a custom `version-script` can't take it. Files the workflow
leaves untracked and not ignored in the checkout are cleaned between groups.

**Job summary.** Every run writes what it did to its summary page: the release
plan and the version PR, what was published and tagged, or why nothing
happened.

**Stale runs.** If the branch a run is on no longer points at the run's commit
when the run starts, or when it would push (queued runs don't always start in
order, and a force-push counts too), the run leaves the version PR alone. The
run for the branch's current commit updates it, which assumes the workflow runs
on pushes to that branch, as the example above does.

**When it publishes.** By default (`publish-on: version-pr-merge`) the publish
path runs only on the push that merges the version PR (a merged PR from this
repository's version branch, found through the pull requests GitHub associates
with the pushed commit), and on any run you start by hand (`workflow_dispatch`,
which the workflow above allows), for a first release or a retry. Other pushes,
and other events such as a schedule, log "Nothing to publish" and stop. `publish-on: every-push`
publishes on every push with nothing pending, as changesets/action does, and
relies on the publish script to skip what's already out. The job needs
`pull-requests: read` (or a `github-token` with it) to look the PR up.

### Settings in a file

The inputs that shape the version PR and the release can live in a committed
`shiprig-action.jsonc` (or `.json`) instead of the workflow, as release-please
keeps its settings in `release-please-config.json`:

```jsonc
// .github/shiprig-action.jsonc
{
  "$schema": "https://raw.githubusercontent.com/rigsmith/shiprig-action/main/schema/shiprig-action.json",
  "prTitle": "chore: release",
  "prDraft": "create",
  "publishOn": "version-pr-merge",
  "createGithubReleases": false,
}
```

- **Where:** `.github/` at the repository root, `.changeset/`, or the
  directory the action runs in (`cwd`). More than one is an error that names
  them all.
- **Keys:** `prTitle`, `commitMessage`, `prDraft`, `prBaseBranch`,
  `publishOn`, `createGithubReleases`, `pushGitTags`, `pushWithGitCli`, `commentReleasedPrs`, `holdLabel` and `releaseNotesFallback`, each
  standing in for the input of the same name, and `releaseAs`, which has no
  input. An unknown key or a wrong type
  fails the run; comments and trailing commas are fine.
- **Precedence:** an input set in the workflow wins, then the file, then the
  default.
- It's separate from shiprig's own release-pipeline config
  (`release.jsonc` / `shiprig.jsonc`), which configures `shiprig release`.
  shiprig's settings go in its own files or the `shiprig-config` input (see
  [shiprig settings in the workflow](#shiprig-settings-in-the-workflow)), not
  here.

The root action and the `version` and `publish` sub-actions all read it.

### Conventional commits

shiprig reads the versioning source from its changeset config. To release from
conventional commits (`feat:`, `fix:`, `feat!:`) instead of changeset files, set:

```jsonc
// .changeset/config.json
{
  "versioning": { "source": "commits" },
}
```

`both` takes changeset files and commits together. Nothing changes in the
workflow: the action asks shiprig what's pending either way.

### shiprig settings in the workflow

Instead of shiprig's config files, the `shiprig-config` input carries the same
settings, as JSON or YAML, in the shape of a unified `shiprig.jsonc`: release
settings at the top level, changeset settings (what `.changeset/config.json`
holds) under `changeset`:

```yaml
- uses: rigsmith/shiprig-action@v0
  with:
    shiprig-config: |
      changeset:
        versioning:
          source: commits
        changelog: github
```

Text that starts with `{` is read as JSON (comments allowed, as in
`shiprig.jsonc`); anything else as YAML. The action passes it to shiprig as the
`SHIPRIG_CONFIG` environment variable, so a custom `version-script` or
`publish-script` runs with the same settings. Every sub-action that runs
shiprig takes the same input. It's an input only: `shiprig-action.jsonc` holds
the action's own settings, not shiprig's.

Each half is checked against the repository on its own: changeset settings in
the input beside a changeset config in the repository are an error naming both,
and so are release settings beside a release config. Changeset settings in the
input and a release config in the repository (or the other way round) work
together. The input needs shiprig 1.30.0 or later; with an older one the
action stops rather than ignore the input.

### Prereleases

`shiprig pre enter next` puts the repo in prerelease mode; the version PR then
releases `-next.N` versions, and its title says so. After `shiprig pre exit`,
the next version PR graduates everything to a stable release.

### Using a custom GitHub token

Pass it through the `github-token` input:

```yaml
with:
  github-token: ${{ secrets.CUSTOM_GITHUB_TOKEN }}
```

Setting a `GITHUB_TOKEN` environment variable does not configure the action.

A GitHub App token is worth it for two reasons the default token can't cover:

- **The version PR's CI starts on its own.** A PR opened with the default token
  gets its `pull_request` checks in an approval-required state (start them with
  **Approve workflows to run**).
- **Pushed tags start other workflows.** A tag the action pushes with the
  default token doesn't trigger anything, so a tag-driven release workflow (a
  GoReleaser build, say) would never run.

```yaml
- id: app-token
  uses: actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1 # v3.2.0
  with:
    client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}
    private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
    permission-contents: write # the version branch, tags, GitHub releases
    permission-pull-requests: write # the version PR
- uses: rigsmith/shiprig-action@v0
  with:
    github-token: ${{ steps.app-token.outputs.token }}
```

The App needs Contents and Pull requests (read and write) on the repository.

### Dry runs

`dry-run: true` rehearses a run and changes nothing remotely or in the
repository:

- **Version path.** It runs `shiprig version --dry-run` and logs the version PR
  it would open or update, with its title. It doesn't commit, push, or open,
  update or close any PR.
- **Publish path.** It checks changelog entries as a real run would, so a
  missing one still fails. Then it runs `shiprig publish --dry-run` (with
  `--from-pack-dir` when given) and logs each tag it would push and each release
  it would create. It doesn't publish, tag, push, release or comment.

A custom `version-script` or `publish-script` **isn't run** in a dry run. The
action can't know whether a script honors a dry-run flag, and one that ignored
it would publish for real. shiprig's own dry run stands in for it. To rehearse
the script too, give it its own dry-run mode and run that in a separate step:

```yaml
- uses: rigsmith/shiprig-action@v0
  with:
    dry-run: ${{ inputs.dry-run }}
    publish-script: pnpm release
- if: inputs.dry-run
  run: pnpm release --dry-run # your script's own flag
```

The job summary lists what a real run would have done. The `published` output
stays `"false"`, and `pr-numbers` is `[]`.

### Pinning a version

`@v0` is the 0.x release line. It moves to each new `v0.x.y` release, as both a
tag and a branch. A release tag (`@v0.6.0`) never moves.

Tags and branches can be moved, though. A release job holds tokens that can
publish packages and push tags, so the safest reference is a full commit SHA,
which can't be changed under you. Pin the SHA of a release tag, and note the
version in a comment so Dependabot or Renovate can update it:

```yaml
- uses: rigsmith/shiprig-action@d772293dd9b998599464b84f58ca0b1395321396 # v0.6.0
```

`git ls-remote https://github.com/rigsmith/shiprig-action 'refs/tags/v0.6.0^{}'`
prints the SHA of a release (the `^{}` line is the commit the tag points to).

## Installing shiprig

Any of these puts shiprig on `PATH`. Pin the version, so a release job always
runs the shiprig it was tested with.

- **npm** (any runner with Node; published with provenance):

  ```yaml
  - run: npm install -g @rigsmith/shiprig@1.31.0
  ```

- **The install script** (Linux and macOS runners):

  ```yaml
  - run: |
      curl -fsSL https://rigsmith.sh | RIGSMITH_VERSION=v1.31.0 sh -s shiprig
      echo "$HOME/.local/bin" >> "$GITHUB_PATH"
  ```

See [rigsmith.dev](https://rigsmith.dev/guide/installation) for Homebrew,
winget and the rest.

## Outputs

- `has-changesets`: whether changeset files exist (counting the ones waiting in
  `.changeset/pre/` after `pre exit`). A release that comes only from
  conventional commits doesn't set it.
- `published`: `"true"` when `publish-script` reported at least one tag through
  `CHANGESETS_OUTPUT`, else `"false"`. It reflects those reports, not a check
  against the registry.
- `published-packages`: a JSON array of the packages it reported, each with its
  version when the script ran.
- `pr-number`: the version PR opened or updated (with `separate-pull-requests`,
  the first group's).
- `pr-numbers`: a JSON array of every version PR opened or updated: one per
  group with `separate-pull-requests`.

## Sub-actions

The root action above combines the steps; the sub-actions split them across jobs.

| Sub-action                                                           | Status                                                               |
| -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [`version`](./version/README.md)                                     | Runs on shiprig                                                      |
| [`publish`](./publish/README.md)                                     | Runs on shiprig, from a pack directory too                           |
| [`pr-comment`](./pr-comment/README.md)                               | Works as is (doesn't use a release tool)                             |
| [`pr-status`](./pr-status/README.md)                                 | Runs on shiprig; adds a changelog preview                            |
| [`select-mode`](./select-mode/README.md), [`pack`](./pack/README.md) | Run on shiprig (`publish-plan`, `pack`); cargo can't go through pack |

The split flow (select-mode → pack → publish) keeps the build out of the job
that holds registry credentials: see [docs/DESIGN.md](docs/DESIGN.md), row 7.

## Migrating from changesets/action

1. Install shiprig in the job (see above). shiprig reads the same
   `.changeset/` directory, changeset files and `config.json`, so nothing there
   needs to change.
2. Replace `uses: changesets/action@v2` with `uses: rigsmith/shiprig-action@v0`.
3. If you set `version-script` or `publish-script` to `changeset …` commands,
   switch them to `shiprig version --yes` and `shiprig publish --yes`, or drop
   `version-script` (that's the default).
4. Publishing now happens only when the version PR merges. If you release by
   pushing version bumps straight to the base branch, set
   `publish-on: every-push`.

The version branch name stays `changeset-release/<base>`, so changeset-bot and
anything else that looks for it keep working. The default PR title and commit
message change: `chore: release 1.2.0` rather than `Version Packages`. Set
`pr-title` and `commit-message` to keep the old ones.

## API

<!-- api-start -->

| Inputs                   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-token`           | The GitHub token to use for authentication. Defaults to the GitHub-provided token. To use a custom token, pass it explicitly to this input.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `publish-script`         | The command to use to build and publish packages, e.g. `shiprig publish --yes`. The action sets CHANGESETS_OUTPUT to a file; `shiprig publish` (or `shiprig tag`) writes an event there for each tag it creates, and the action reads them back to push the tags and create releases.                                                                                                                                                                                                                                                                       |
| `version-script`         | The command to update versions, edit CHANGELOGs, and consume changesets. Defaults to `shiprig version --yes`                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `commit-message`         | The commit message. Defaults to the pull request's default title. Can also be set as `commitMessage` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                                                                                                                                                              |
| `pr-title`               | The pull request title. Defaults to `chore: release` plus what it releases: `chore: release 1.2.0` when everything shares one version, `chore: release core@1.2.0, ui@0.5.0` for up to three packages, and `chore: release 5 packages` beyond that. Can also be set as `prTitle` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                  |
| `separate-pull-requests` | Open a version PR per release group (packages that must be versioned together) instead of one for everything, so packages can release on their own schedules, as release-please's `separate-pull-requests`. Needs shiprig 1.22.0. Defaults to `false`. Can also be set as `separatePullRequests` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                  |
| `hold-label`             | A label on the version PR that stops the action from updating its branch, so it can be edited by hand. Defaults to `release:hold`. Can also be set as `holdLabel` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                                                                                                 |
| `pr-draft`               | Controls draft PR behavior. Use 'create' to create new version PRs as draft, or 'always' to also convert existing version PRs back to draft when updating them. Can also be set as `prDraft` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                                                                      |
| `pr-base-branch`         | Sets the base branch of the PR. Defaults to `github.ref_name`. Can also be set as `prBaseBranch` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `create-github-releases` | Whether to create GitHub releases after publish. Defaults to `true`. Can also be set as `createGithubReleases` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                                                                                                                                                    |
| `comment-released-prs`   | Whether to comment "released in" on each pull request whose changeset shipped, once the tags are pushed. Defaults to `true`. Can also be set as `commentReleasedPrs` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                                                                                              |
| `push-git-tags`          | Whether to create git tags after publish. If `create-github-releases` is set to `true`, this option will also always be `true`. Defaults to `true`. Can also be set as `pushGitTags` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                                                                              |
| `publish-on`             | When the publish path runs, once no changesets are pending. `version-pr-merge` (the default): only on the push that merges the version PR (`changeset-release/<base>`), and on a run started by hand (`workflow_dispatch`); other events don't publish. `every-push`: on every push with nothing pending, as changesets/action does, relying on the publish script to skip what's already out. Can also be set as `publishOn` in `shiprig-action.jsonc`; this input wins over the file.                                                                     |
| `release-notes-fallback` | What a GitHub release does when its package's CHANGELOG has no entry for the version. `error` (the default): the run fails before the publish script runs, naming each package, so nothing is published. `generate`: the release gets notes GitHub generates from the merged pull requests. `skip`: no release is created. Either of the last two warns instead of failing. Can also be set as `releaseNotesFallback` in `shiprig-action.jsonc`; this input wins over the file.                                                                             |
| `dry-run`                | Rehearse the run without changing anything. The version path runs `shiprig version --dry-run` and logs the version PR it would open or update; the publish path checks changelog entries, runs `shiprig publish --dry-run` and logs the tags and releases it would create. Nothing is committed, pushed, tagged, published or released, and no PR is opened, updated or closed. A custom `version-script` or `publish-script` isn't run, since the action can't know it honors a dry-run flag; shiprig's own dry run stands in for it. Defaults to `false`. |
| `push-with-git-cli`      | Whether to use the Git CLI instead of the GitHub API to push release commits and tags. Defaults to `false`. When using the GitHub API, commits and tags are signed using GitHub's GPG key and attributed to the user or app that owns the `github-token`. Can also be set as `pushWithGitCli` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                     |
| `nuget-user`             | The nuget.org account (user or organization) that owns your .NET packages, for NuGet trusted publishing. The action sets it as `NUGET_USER` for shiprig, which then trades the job's OIDC token for a short-lived NuGet API key when a .NET package is due to publish (needs `id-token: write` and shiprig 1.31.0 or later). Defaults to a `NUGET_USER` the workflow sets; empty leaves that one alone.                                                                                                                                                     |
| `cwd`                    | The working directory to run shiprig in. Defaults to the root of the repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `shiprig-config`         | shiprig settings for this run, in place of config files in the repository: JSON or YAML shaped like a unified `shiprig.jsonc` (release settings at the top level, changeset settings under `changeset`). Passed to shiprig as SHIPRIG_CONFIG, so custom scripts see them too. Either half beside a repository config of the same kind is an error. Without either, shiprig runs on its defaults. Needs shiprig 1.30.0 or later.                                                                                                                             |

| Outputs              | Description                                                                                                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `published`          | A "true" or "false" string value to indicate whether the publish script reported any tag (a `git-tag` event through CHANGESETS_OUTPUT, which `shiprig publish` and `shiprig tag` write). It reflects those reports, not a registry check. |
| `published-packages` | A JSON array of the packages whose tags the publish script reported, each at its version when the script ran, e.g. `[{"name": "@xx/xx", "version": "1.2.0"}, {"name": "@xx/xy", "version": "0.8.9"}]`                                     |
| `has-changesets`     | A "true" or "false" string value about whether changeset files exist (including those waiting in .changeset/pre/ after `pre exit`). A release from conventional commits alone doesn't set it.                                             |
| `pr-number`          | The pull request number that was created or updated (with separate-pull-requests, the first group's)                                                                                                                                      |
| `pr-numbers`         | A JSON array of every version pull request created or updated, one per release group with separate-pull-requests                                                                                                                          |

<!-- api-end -->

[job-permissions]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idpermissions
