# 2026-12-01: Release tags on merge (AI-416)

**Decision (Andy, 2026-11-30):** tagging the baseline CLI must never be a manual step. On the decision card he chose "Control plane tags on merge".

**What that means:**

- A PR merged into andy-intelligence's `main` whose `BASELINE_CLI` (in `platform/baseline/files.mjs`) names a missing tag gets that tag at the merge commit (ADR-0168).
- The tag rulesets split: `protect-release-tags` (move, delete: admins only) and `create-release-tags` (create: admins, plus the App on this repo only). Risk R-AI-416.
- One-time: after this merges and deploys, Andy runs `apply` on this repo (adds the new ruleset and the App bypass), then the next merge, or a redelivery of this PR's merge event, creates `v1.3.0`.
