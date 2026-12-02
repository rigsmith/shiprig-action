---
"shiprig-action": patch
---

A private package, or one in the changeset config's `ignore` list, may now have no `version` (an experiment folder's `package.json`, say). The action used to fail on it with "reported a package with no version"; it now leaves it out of everything that versions, tags or releases. A public, unignored package with no version is still an error.
