---
"shiprig-action": minor
---

A `nuget-user` input (on the root action and the publish sub-action) sets `NUGET_USER` for shiprig, so NuGet trusted publishing needs no login step: with `id-token: write` and no `dotnet.auth`, shiprig 1.30.1 trades the job's OIDC token for a NuGet API key itself, and only when a .NET package is due. An empty `nuget-user` leaves a `NUGET_USER` the workflow set alone. The README now opens with the shortest working workflow (trusted publishing to npm and nuget.org) and documents the nuget.org setup: the trusted publishing policy names the repository and the workflow file, `NUGET_USER` is the account the policy belongs to, packages go to nuget.org's v3 URL when no `packageSource` is set, and projects with `IsPackable` false aren't released.
