# shiprig-action

## 0.9.0

### Minor Changes

- [#62](https://github.com/rigsmith/shiprig-action/pull/62) [`e388b3a`](https://github.com/rigsmith/shiprig-action/commit/e388b3a0e8adb46d25f2237b2495e16abb03047f) - A `nuget-user` input (on the root action and the publish sub-action) sets `NUGET_USER` for shiprig, so NuGet trusted publishing needs no login step: with `id-token: write` and no `dotnet.auth`, shiprig 1.30.1 trades the job's OIDC token for a NuGet API key itself, and only when a .NET package is due. An empty `nuget-user` leaves a `NUGET_USER` the workflow set alone. The README now opens with the shortest working workflow (trusted publishing to npm and nuget.org) and documents the nuget.org setup: the trusted publishing policy names the repository and the workflow file, `NUGET_USER` is the account the policy belongs to, packages go to nuget.org's v3 URL when no `packageSource` is set, and projects with `IsPackable` false aren't released.
- [#61](https://github.com/rigsmith/shiprig-action/pull/61) [`8800169`](https://github.com/rigsmith/shiprig-action/commit/88001698897eba3601d5a33730e87d0eec0b2108) - Add a `shiprig-config` input (JSON or YAML, shaped like a unified `shiprig.jsonc`) to the action and every sub-action that runs shiprig, passed to shiprig as `SHIPRIG_CONFIG`. A repository with no shiprig config now runs on shiprig's defaults. Both need shiprig 1.30.0 or later.

### Patch Changes

- [#60](https://github.com/rigsmith/shiprig-action/pull/60) [`d4b0e4d`](https://github.com/rigsmith/shiprig-action/commit/d4b0e4d7005382d4001ec3bc42504bf99f954cfa) - A release published by a run on a later commit than the version PR's merge (a `workflow_dispatch` run started after the merge's own run failed, say) now posts the "released in" comments too. The action looked for consumed changesets only in the run's own commit, which removed none, so it found nothing to comment on. It now finds the release commit as the one that added the released version's changelog entry, and reads the changesets that commit consumed.
- [#58](https://github.com/rigsmith/shiprig-action/pull/58) [`cd355ad`](https://github.com/rigsmith/shiprig-action/commit/cd355ad27e3f8b7ccc331247151b262fdf9b0d0c) - A private package, or one in the changeset config's `ignore` list, may now have no `version` (an experiment folder's `package.json`, say). The action used to fail on it with "reported a package with no version"; it now leaves it out of everything that versions, tags or releases. A public, unignored package with no version is still an error.

## 0.8.3

### Patch Changes

- [#55](https://github.com/rigsmith/shiprig-action/pull/55) [`84cbee0`](https://github.com/rigsmith/shiprig-action/commit/84cbee0f74e5eda6cf5e125973713715c0f82dd4) - A tag several packages share (`"tagTemplate": "v${version}"` in a lockstep repo) is pushed once, however many `git-tag` events name it. A shiprig that reports one event per package of a shared tag no longer fails the run after publishing, with each extra push of the same tag refused as "Reference already exists". Every package of the tag still counts as released, in `published-packages`, the job summary and the "released in" comments. When the action creates the GitHub releases itself, a shared tag gets one release, with a `## <name>@<version>` section per package as shiprig's combined release writes them.
- [#53](https://github.com/rigsmith/shiprig-action/pull/53) [`8d9a093`](https://github.com/rigsmith/shiprig-action/commit/8d9a093aee94e696ccb6a61c2d5a61539497655e) - Packages released in lockstep under one shared tag (`"tagTemplate": "v${version}"`) now get their first release and their changelog check. A `v<version>` tag used to be matched to a package only when exactly one package was at that version, so a shared `v1.0.0` covering several packages matched none of them: `releaseAs` at the version on disk opened no version PR ("Nothing to publish"), and a missing changelog entry went unnoticed before publishing. The tag now covers every package at its version; `<name>@<version>` tags work as before.

## 0.8.2

### Patch Changes

- [#51](https://github.com/rigsmith/shiprig-action/pull/51) [`3fc2c4b`](https://github.com/rigsmith/shiprig-action/commit/3fc2c4b9ade5f45d2f70a61d0d2ebd5424814104) - The action's own GitHub releases are titled after their tag again (`v<version>`), not `shiprig-action@0.8.1` as 0.8.1's was. The action releases itself with the shiprig pinned in its lockfile, now 1.28.0, whose `shiprig forge-release` titles each per-package release after its tag. Nothing changes for workflows that use the action.

## 0.8.1

### Patch Changes

- [#48](https://github.com/rigsmith/shiprig-action/pull/48) [`9998cad`](https://github.com/rigsmith/shiprig-action/commit/9998cad6aac5597f6435b095d10b12b7d050457e) - Combined GitHub releases work in a checkout with no git credentials (`actions/checkout` with `persist-credentials: false`). `shiprig forge-release` pushes the combined tag (`v${version}`) with plain `git push`, which failed there with `tag v0.2.0: pushing: exit status 128` after the publish and the per-package tags had gone through. The action now gives that one process its `github-token`, as a command-scoped `http.extraheader` in git's environment (`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`, for the GitHub server URL and each `origin` push URL on that server), the same way `push-with-git-cli` pushes. The token now goes only to the GitHub server, for `push-with-git-cli` too: an `origin` push URL on another host (a mirror, a self-hosted forge) no longer gets it. The header is masked in the log and never written to `.git/config`, and it replaces a header the checkout persisted rather than adding a second one. `dry-run: true` gets it too: `forge-release --dry-run` looks the combined tag up on `origin`, which a private repository refuses without credentials; it pushes nothing. Other shiprig calls get no credentials. Nothing changes in what a workflow must configure.

## 0.8.0

### Minor Changes

- [#46](https://github.com/rigsmith/shiprig-action/pull/46) [`3204e8d`](https://github.com/rigsmith/shiprig-action/commit/3204e8df6711173dfc13ecbbc92dda7beb116118) - GitHub releases come from `shiprig forge-release`, so they follow `forgeRelease` in `.changeset/config.json`: one release per package (the default, as before) or, with `"forgeRelease": { "mode": "combined", "name": "Acme ${version}", "tag": "v${version}" }`, one release per version, marked latest. After a publish the action pushes the per-package tags, runs `shiprig forge-release --json` with its `github-token`, and logs each release it created or found already there, with its URL; a failure fails the run with shiprig's message. `dry-run: true` runs `shiprig forge-release --dry-run --json`. The `published` and `published-packages` outputs are unchanged. This is with `release-notes-fallback: error`, the default: `generate` and `skip` keep the action's own per-package releases, exactly as before, and combined mode with either of them fails before publishing. It needs shiprig 1.27.0; with an older shiprig the action creates one release per package itself, as before, and warns to upgrade.

## 0.7.0

### Minor Changes

- [#44](https://github.com/rigsmith/shiprig-action/pull/44) [`f096044`](https://github.com/rigsmith/shiprig-action/commit/f096044cc0e24a59f0f868abc83fc3f04982f73d) - A missing changelog entry now fails the run before anything is published, not after. The action asks `shiprig tag --dry-run` what the publish would tag, and if a package's `CHANGELOG.md` has no entry for that version, the run stops there and names each such package. It used to surface only at the package's GitHub release, once the packages were published and the tags pushed, and the release got the whole changelog as its notes. The new `release-notes-fallback` input (`releaseNotesFallback` in `shiprig-action.jsonc`) chooses what happens instead: `error` (the default), `generate` (GitHub writes the release notes from the merged PRs) or `skip` (no release). The `publish` sub-action takes it too.
- [#44](https://github.com/rigsmith/shiprig-action/pull/44) [`f096044`](https://github.com/rigsmith/shiprig-action/commit/f096044cc0e24a59f0f868abc83fc3f04982f73d) - `dry-run: true` rehearses a run without changing anything. The version path runs `shiprig version --dry-run` and logs the version PR it would open or update. The publish path checks changelog entries, runs `shiprig publish --dry-run` and logs the tags and releases it would create. Nothing is committed, pushed, tagged, published or released, and no PR is opened or updated. A custom `version-script` or `publish-script` isn't run in a dry run, because the action can't know the script honors a dry-run flag; shiprig's own dry run stands in for it.
- [#44](https://github.com/rigsmith/shiprig-action/pull/44) [`f096044`](https://github.com/rigsmith/shiprig-action/commit/f096044cc0e24a59f0f868abc83fc3f04982f73d) - A `releaseAs` entry naming a package's own current version, while that version is unreleased, is now a first release at the version on disk. The action enters version mode for it even with no changesets, and passes `--release-as <pkg>=<version>` to shiprig, which writes the changelog entry without bumping. The version PR is titled for that version, and the job summary shows it as a first release. The version counts as unreleased while the package's changelog has no entry for it and its tag doesn't exist, so once the version PR merges, the package publishes. The `select-mode` sub-action does the same. This needs a shiprig release that supports `--release-as` at the current version.

### Patch Changes

- [#44](https://github.com/rigsmith/shiprig-action/pull/44) [`f096044`](https://github.com/rigsmith/shiprig-action/commit/f096044cc0e24a59f0f868abc83fc3f04982f73d) - Each release now moves a `v0` tag to the release commit as well as the `v0` branch, so `uses: rigsmith/shiprig-action@v0` follows the latest `v0.x.y` as a tag, the way GitHub's guidance for actions expects. The README now covers pinning a full commit SHA.

## 0.6.0

### Minor Changes

- [#26](https://github.com/rigsmith/shiprig-action/pull/26) [`e16a143`](https://github.com/rigsmith/shiprig-action/commit/e16a1435e86fb5f7d6c32f0323534cfaf394b43d) - A `release:hold` label on the version PR stops the action from updating its branch, so it can be edited by hand (`hold-label` / `holdLabel` names another label). Every run writes what it did to the job summary: the plan and the version PR, what was published and tagged, or why nothing happened. And a release from conventional commits, which consumes no changesets, now gets "released in" comments too, on the pull requests its changelog sections reference.
- [#28](https://github.com/rigsmith/shiprig-action/pull/28) [`3346a85`](https://github.com/rigsmith/shiprig-action/commit/3346a85da5be98132d0811a9ebb2e827f9425d7c) - The `pr-status` sub-action runs on shiprig: its comment shows each package's new version and a changelog preview of the pull request's own entries, in any ecosystem shiprig supports. It no longer needs `@changesets/cli`.
- [#30](https://github.com/rigsmith/shiprig-action/pull/30) [`a943cc3`](https://github.com/rigsmith/shiprig-action/commit/a943cc3d29062d6d8fe8f5e37a55b434d1398c3b) - `pr-status` previews with `shiprig version --changelog --since`, so a repository that also versions from conventional commits gets the PR's plan and changelog preview too, scoped to the PR's own commits and changesets, instead of a note. A PR that releases from its commits alone gets a "Release detected" comment.
- [#36](https://github.com/rigsmith/shiprig-action/pull/36) [`c746223`](https://github.com/rigsmith/shiprig-action/commit/c7462234ff93c2e2773a874a7e84ccf1a0c6688f) - pr-status warns about packages a PR changes that nothing in it releases. The comment names them under **Changed but not released**, the run gets a warning annotation, and the new `unreleased-packages` output lists them. A package named in one of the PR's changesets, `none` included, counts as decided. It's a warning only, and never fails the job.
- [#33](https://github.com/rigsmith/shiprig-action/pull/33) [`aa129ad`](https://github.com/rigsmith/shiprig-action/commit/aa129adb4bee93db3a7021bc118c702f1073e994) - `releaseAs` in `shiprig-action.jsonc` releases a package at an exact version, as release-please's `release-as` does: `{ "releaseAs": { "my-lib": "2.0.0" } }` puts 2.0.0 in the version PR. It applies while the package is releasing and below that version, and is skipped once the package reaches it, so the entry can stay in the file. It waits out prereleases, and can't be combined with a custom `version-script`.
- [#34](https://github.com/rigsmith/shiprig-action/pull/34) [`f7fb542`](https://github.com/rigsmith/shiprig-action/commit/f7fb5424e248bed737f6988afa72add6db4eb8f0) - `separate-pull-requests: true` opens a version PR per release group (packages that must be versioned together: one changeset naming both, a dependency, a fixed or linked group, a shared version file) instead of one for everything, as release-please's `separate-pull-requests` does, so packages can release on their own schedules. Each group's branch is `changeset-release/<base>/<group>`; merging any of them publishes, a group's PR is closed once nothing in it is pending (unless held), and the new `pr-numbers` output lists them all. Needs shiprig 1.22.0.
- [#29](https://github.com/rigsmith/shiprig-action/pull/29) [`d3ba629`](https://github.com/rigsmith/shiprig-action/commit/d3ba6298965b4f7edd1b29970d7caf62604fa43b) - shiprig-action now needs shiprig 1.21.0 or later, and checks for it before doing anything: an older shiprig fails with the minimum named, instead of partway through with a missing-command error. Update the job's shiprig install to 1.21.0.
- [#31](https://github.com/rigsmith/shiprig-action/pull/31) [`5ff3016`](https://github.com/rigsmith/shiprig-action/commit/5ff301603bd11f8332831653c2884d3c4651e20b) - The `select-mode`, `pack` and `publish` sub-actions run on shiprig: `select-mode` plans with `shiprig publish-plan`, `pack` builds with `shiprig pack`, and `publish` takes `pack-dir-artifact-id` and publishes exactly the packed files with `shiprig publish --from-pack-dir`, building nothing. The build → pack → publish job split now works beyond npm (NuGet too; cargo publishes from source, so it's refused at pack). The action no longer depends on `@changesets/cli`.

## 0.5.0

### Minor Changes

- [#24](https://github.com/rigsmith/shiprig-action/pull/24) [`166695c`](https://github.com/rigsmith/shiprig-action/commit/166695c) Thanks [@JohnCampionJr](https://github.com/JohnCampionJr)! - After a release, each pull request whose changeset shipped gets a "🚀 Released in" comment naming the package versions it went out in, linked to their releases. The pull requests are found from the changesets the version PR's merge consumed, so a monorepo PR is credited only for the packages its changeset named; re-runs don't comment twice, and a failed comment only warns. On by default; `comment-released-prs: false` (or `commentReleasedPrs` in `shiprig-action.jsonc`) turns it off.

## 0.4.0

### Minor Changes

- [#21](https://github.com/rigsmith/shiprig-action/pull/21) [`1f7317a`](https://github.com/rigsmith/shiprig-action/commit/1f7317a) Thanks [@JohnCampionJr](https://github.com/JohnCampionJr)! - Settings can live in a committed `shiprig-action.jsonc` (or `.json`) in `.github/`, `.changeset/` or the working directory: `prTitle`, `commitMessage`, `prDraft`, `prBaseBranch`, `publishOn`, `createGithubReleases`, `pushGitTags` and `pushWithGitCli`, each standing in for the input of the same name. An input set in the workflow wins over the file, and the file over the default. Unknown keys and wrong types fail the run; a JSON schema is in `schema/shiprig-action.json`.

### Patch Changes

- [#19](https://github.com/rigsmith/shiprig-action/pull/19) [`ad4e81a`](https://github.com/rigsmith/shiprig-action/commit/ad4e81a) Thanks [@JohnCampionJr](https://github.com/JohnCampionJr)! - A run whose commit the base branch has already moved past no longer touches the version PR, so a queued run that starts after a newer one can't reset `changeset-release/<base>` to older changes or reopen a version PR that was just merged. The "Nothing to publish" message no longer suggests starting the workflow by hand to workflows that can't be.

## 0.3.0

### Minor Changes

- [#17](https://github.com/rigsmith/shiprig-action/pull/17) [`5194ebe`](https://github.com/rigsmith/shiprig-action/commit/5194ebe) Thanks [@JohnCampionJr](https://github.com/JohnCampionJr)! - The publish path now runs only on the push that merges the version PR, and on runs started by hand (`workflow_dispatch`), instead of on every push with nothing pending. Set `publish-on: every-push` for the old behaviour. A tag the publish script already pushed is no longer reported as "Failed to create git tag … Reference already exists"; a tag the action can't push now fails the run instead of being assumed pushed.

## 0.2.0

### Minor Changes

- [#13](https://github.com/rigsmith/shiprig-action/pull/13) [`43fbc00`](https://github.com/rigsmith/shiprig-action/commit/43fbc00) Thanks [@JohnCampionJr](https://github.com/JohnCampionJr)! - The version PR's default title and commit message name what it releases: `chore: release 1.2.0` when everything shares one version, the packages by short name for up to three (`chore: release core@1.2.0, ui@0.5.0`), and a count beyond that. They were `Version Packages`; set `pr-title` and `commit-message` to keep that. A title or message you set still gets the ` (tag)` suffix in prerelease mode; the default doesn't need it, since the version already carries the tag.

## 0.1.0

### Minor Changes

- [#10](https://github.com/rigsmith/shiprig-action/pull/10) [`633d1ba`](https://github.com/rigsmith/shiprig-action/commit/633d1ba) Thanks [@JohnCampionJr](https://github.com/JohnCampionJr)! - First release: changesets/action driving [shiprig](https://rigsmith.dev) instead of the npm-only Changesets CLI. One version PR and one set of releases across every ecosystem shiprig supports, from changesets and/or conventional commits. Needs shiprig ≥ 1.20.0 in the job. The `select-mode`, `pack` and `pr-status` sub-actions aren't ported yet.
