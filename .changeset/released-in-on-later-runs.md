---
"shiprig-action": patch
---

A release published by a run on a later commit than the version PR's merge (a `workflow_dispatch` run started after the merge's own run failed, say) now posts the "released in" comments too. The action looked for consumed changesets only in the run's own commit, which removed none, so it found nothing to comment on. It now finds the release commit as the one that added the released version's changelog entry, and reads the changesets that commit consumed.
