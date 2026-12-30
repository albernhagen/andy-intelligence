# Prod alerts

AI-209: M6.19, ADR-0114. A `cloud-run` project's prod service gets two Cloud Monitoring alerts, emailed to the environment's `alert_email`:

| Alert         | Fires when                                                             |
| ------------- | ---------------------------------------------------------------------- |
| `Prod down`   | `/health` fails from 2 of 3 US regions for 5 minutes (checked every 5) |
| `Prod errors` | More than 5 5xx responses in 5 minutes                                 |

Dev environments don't get them (`prod_alerts_enabled = false` in the `dev-and-prod` root). A service behind Cloud Run IAM gets only `Prod errors`. Cost: about $0.20/month per prod service. Prod alerts also open a bug ticket in the project's Up next once its alert identity is set ([`alert-tickets.md`](alert-tickets.md), AI-1348); the ticket lists the prod deploys in the hour before the alert started and any log lines the policy's documentation lists under a `Log lines:` line (AI-1349). These two policies have no such line, so their tickets say no log detail was added. Error budgets are out of scope (Andy, 2026-12-29).

**How it works:** Terraform in the project's `infra/` root creates a Cloud Monitoring uptime check on `/health` and two alert policies that notify the environment's email channel. Google Cloud runs the checks and sends the email; the control plane is not involved.

**How to use:** apply the project's `infra/` root (runbook [`project-env.md`](../runbooks/project-env.md) "Prod alerts"); the app must answer `/health` with 2xx.

**Code:** `infra/modules/project-alerts` and `infra/modules/project-alert-channel`, called from `infra/modules/project-env/observability.tf`.
