# rigsmith/shiprig-action/pr-status

This action generates the changesets status in PRs: whether the PR has changeset files, which packages they release and at what version, and a **changelog preview** of the entries the PR's own changesets add.

It runs on shiprig, so it covers every ecosystem shiprig supports, not only npm. The plan comes from `shiprig status --since <base>` and the preview from `shiprig version --changelog --since <base>`, both limited to what the PR adds: its changesets and, when the repository also versions from conventional commits (`versioning.source` of `commits` or `both`), its commits. Changesets and commits already on the base branch stay out of both. A PR in such a repository that releases from its commits alone gets a "Release detected" comment with the plan and preview. With commits as the only source, a changeset carries no release intent, so the comment goes by the plan alone, and a PR that releases nothing is pointed at a releasing conventional commit (`feat:`, `fix:`) rather than a changeset.

When the PR changes a package that nothing in it releases, the comment names it under **Changed but not released**. That's a package no changeset of the PR's names (a `none` bump counts as a decision), no commit of the PR's releases, and no dependency cascades to. The action also logs a warning annotation and sets the `unreleased-packages` output. It never fails over this: whether a change needs a release is the author's call. To block such PRs instead, run `shiprig status --since <base>` as a required check.

It requires the repo to be checked out, and will automatically fetch the PR head ref into a temporary detached worktree in order to infer the changed files and packages.

## Requirements

- Needs repo checked out
- **shiprig ≥ 1.21.0** (≥ 1.30.0 without a shiprig config, or for `shiprig-config`) on `PATH` (or at `$SHIPRIG_BIN`), as for the [root action](../README.md#installing-shiprig); checked before anything runs
- [Job permissions][job-permissions]: _none_
- [Workflow triggers][workflow-triggers]:
  - [`pull_request`][trigger-pull-request]
  - [`pull_request_target`][trigger-pull-request-target]

> [!CAUTION]
> **Do not run untrusted code** when using the `pull_request_target` event.
>
> `pull_request_target` can be useful to support PRs from forks, however it enables write permissions by default which can be a security risk if untrusted code is executed and the permissions aren't scoped down.

[job-permissions]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idpermissions
[workflow-triggers]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
[trigger-pull-request]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request
[trigger-pull-request-target]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target

## Usage

> [!TIP]
> Check out [the docs](https://changesets.dev/guide/automating#non-blocking) to learn how to set up commenting changesets status on PRs.

## API

<!-- api-start -->

| Inputs           | Description                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shiprig-config` | shiprig settings for this run, in place of config files in the repository: JSON or YAML shaped like a unified `shiprig.jsonc` (release settings at the top level, changeset settings under `changeset`). Passed to shiprig as SHIPRIG_CONFIG, so custom scripts see them too. Either half beside a repository config of the same kind is an error. Without either, shiprig runs on its defaults. Needs shiprig 1.30.0 or later. |

| Outputs               | Description                                                                                                                                                                                                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `comment-body`        | The generated comment body to present the changesets status in PRs.                                                                                                                                                                                                                                      |
| `unreleased-packages` | A JSON array of the packages the PR changes that nothing in it releases: no changeset names them (`none` counts), no commit of theirs releases, and no dependency cascades to them. It's `[]` when every changed package is accounted for. The action logs a warning for them and never fails over them. |

<!-- api-end -->
