# 2026-12-01: Project AI deploys like a managed project (AI-427)

**Decision (Andy, 2026-12-01):** set project AI's deploy kind to `cloud-run`, prod-only, now, instead of after AI-111: M5.4: First managed project live (the [2026-11-26 handoff](2026-11-26-final-handoff.md) had said wait).

**Why it fits:** AI's own `deploy.yml` and `release.yml` already meet the ADR-0114 release contract: OIDC deployment reports, `workflow_dispatch` promote/rollback, the shared `deploy-prod` concurrency group, and the same `paths-ignore` as `isNonDeployPath`. Only the setting said `none`.

**What changes:** AI's code merges go Ready for review → Verifying → Done, with one verify run (read-only against prod, signed out) per deploy; promote/rollback works for AI from the UI and MCP. Revert: set the deploy kind back to `none` (Settings or MCP `set_deploy_kind`); move tickets left in Verifying by hand.

**Follow-up (not done):** move AI's workflows onto the template `deploy.yml`/`release.yml` that read repo variables (`cloud-run-caller-config`); needs repo variables set on the prod deploy.
