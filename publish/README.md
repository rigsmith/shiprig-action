# rigsmith/shiprig-action/publish

This action publishes packages with shiprig (by default `shiprig publish --yes`), then pushes the git tags it reports and makes their GitHub releases with `shiprig forge-release` (shiprig 1.27.0 and later), following `forgeRelease` in `.changeset/config.json`: one release per package by default, or one combined release per version, with `release-notes-fallback: error` (the default; `generate` and `skip` keep the action's own per-package releases, and combined mode with either fails before publishing). See [GitHub releases](../README.md#github-releases). With an older shiprig it creates one release per package itself, and warns.

With `pack-dir-artifact-id`, it downloads the directory [pack](../pack/README.md) built and runs `shiprig publish --from-pack-dir`: exactly those files are published, in dependency order and under their npm dist-tag, building nothing, and each must still match the sha256 pack recorded. A custom `script` isn't given the directory, so the two can't be combined.

## Requirements

- Needs repo checked out and **shiprig ≥ 1.21.0** (≥ 1.30.0 without a shiprig config, or for `shiprig-config`) on `PATH` (or at `$SHIPRIG_BIN`); checked before anything runs
- [Job permissions][job-permissions]:
  - `contents: write`: to push the git tags and create GitHub releases
  - `pull-requests: write`: to comment "released in" on the pull requests
    whose changesets shipped (or set `comment-released-prs: false`)
  - `id-token: write`: if using [trusted publishing](https://docs.npmjs.com/trusted-publishers), which npm only accepts from GitHub-hosted runners
- [Workflow triggers][workflow-triggers]: _any_

## Usage

> [!TIP]
> See [the root README](../README.md) for a complete workflow and for installing shiprig.

## API

<!-- api-start -->

| Inputs                   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-token`           | The GitHub token to use for authentication. Defaults to the GitHub-provided token. To use a custom token, pass it explicitly to this input.                                                                                                                                                                                                                                                                                                                                     |
| `script`                 | The command to use to publish packages                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pack-dir-artifact-id`   | The artifact id the pack sub-action output: publish exactly those files with `shiprig publish --from-pack-dir`, building nothing. Can't be combined with `script`.                                                                                                                                                                                                                                                                                                              |
| `create-github-releases` | Whether to create Github releases after publish. Defaults to `true`. Can also be set as `createGithubReleases` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                                                                        |
| `comment-released-prs`   | Whether to comment "released in" on each pull request whose changeset shipped, once the tags are pushed. Defaults to `true`. Can also be set as `commentReleasedPrs` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                                  |
| `push-git-tags`          | Whether to create git tags after publish. If `create-github-releases` is set to `true`, this option will also always be `true`. Defaults to `true`. Can also be set as `pushGitTags` in `shiprig-action.jsonc`; this input wins over the file.                                                                                                                                                                                                                                  |
| `release-notes-fallback` | What a GitHub release does when its package's CHANGELOG has no entry for the version. `error` (the default): the run fails before the publish script runs, naming each package, so nothing is published. `generate`: the release gets notes GitHub generates from the merged pull requests. `skip`: no release is created. Either of the last two warns instead of failing. Can also be set as `releaseNotesFallback` in `shiprig-action.jsonc`; this input wins over the file. |
| `nuget-user`             | The nuget.org account (user or organization) that owns your .NET packages, for NuGet trusted publishing. The action sets it as `NUGET_USER` for shiprig, which then trades the job's OIDC token for a short-lived NuGet API key when a .NET package is due to publish (needs `id-token: write` and shiprig 1.30.1 or later). Defaults to a `NUGET_USER` the workflow sets; empty leaves that one alone.                                                                         |
| `cwd`                    | The working directory to run shiprig (or the custom script) in. Defaults to the root of the repository.                                                                                                                                                                                                                                                                                                                                                                         |
| `shiprig-config`         | shiprig settings for this run, in place of config files in the repository: JSON or YAML shaped like a unified `shiprig.jsonc` (release settings at the top level, changeset settings under `changeset`). Passed to shiprig as SHIPRIG_CONFIG, so custom scripts see them too. Either half beside a repository config of the same kind is an error. Without either, shiprig runs on its defaults. Needs shiprig 1.30.0 or later.                                                 |

| Outputs              | Description                                                                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `published`          | A "true" or "false" string value to indicate whether the publish script reported any tag (a `git-tag` event through CHANGESETS_OUTPUT). It reflects those reports, not a registry check.                                                            |
| `published-packages` | A JSON array of the packages whose tags the publish script reported (a `git-tag` event through CHANGESETS_OUTPUT), each at its version when the script ran, e.g. `[{"name": "@xx/xx", "version": "1.2.0"}, {"name": "@xx/xy", "version": "0.8.9"}]` |

<!-- api-end -->

[job-permissions]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idpermissions
[workflow-triggers]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
