# Cost guardrails

$10/month budget alerts (hosting's half of the platform's $20, AI-1351), usage alerts, caps, opt-in kill switch at 150% of budget

Managed projects: each environment's GCP project gets its own budget ($10/month default, same thresholds) and an opt-in kill switch, from `infra/modules/project-budget` via `infra/billing` (AI-162). Andy adds the project and applies.

`cloud-run` projects: each environment's Cloud Run services get the same caps (scale to zero, max instances, concurrency, timeout), log exclusions and usage alerts from `infra/modules/project-env` (AI-201); runbook [`project-env.md`](../runbooks/project-env.md).

**How it works:** Terraform in `infra/billing` sets the budget and its alerts; the opt-in kill switch sends budget status through Pub/Sub to a workflow that scales the control plane to zero. Managed projects get the same from `infra/modules/project-budget` and `infra/modules/project-env`.

**How to use:** [`docs/runbooks/billing.md`](../runbooks/billing.md)
