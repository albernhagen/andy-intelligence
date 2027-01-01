# Workflow edits that merge without Andy

On Autopilot, a PR that edits a GitHub workflow merges by itself when the edit adds no access and both [reviews started from main](review-from-main.md) passed (AI-1434, ADR-0745). Managed projects get the same rule once `review-dispatch.yml` is on their `main` (AI-1521, ADR-0773).

**How it works:** the merge check parses the workflow on `main` and on the PR's commit (`packages/domain/src/gate-workflow.ts`). It waits for Andy when the edit adds a secret, write permission, environment, trigger, action, machine or container, or pastes a new `${{ }}` value into a script. It always waits for a new, renamed or deleted workflow, for one that deploys, writes or reviews PRs, and for a changed job that holds an identity token (`id-token`). Every other owner-merge file in the PR still holds it.

**How to use:** nothing to turn on beyond Autopilot and Merge when green. To see why one waits, read the ticket's note for a build's PR, or Cloud Logging `jsonPayload.message="workflow changes wait for Andy"` for a session's. Turning Autopilot off makes every workflow change wait again.

Risk: [R-AI-1434](../security/risks/R-AI-1434.md).
