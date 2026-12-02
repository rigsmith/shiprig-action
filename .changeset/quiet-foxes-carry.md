---
"shiprig-action": minor
---

Add a `shiprig-config` input (JSON or YAML, shaped like a unified `shiprig.jsonc`) to the action and every sub-action that runs shiprig, passed to shiprig as `SHIPRIG_CONFIG`. A repository with no shiprig config now runs on shiprig's defaults. Both need shiprig 1.30.0 or later.
