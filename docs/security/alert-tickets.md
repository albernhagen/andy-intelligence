# Threat model: Alert tickets

AI-1347 (ADR-0657): a managed project's production alert, pushed by Pub/Sub, opens one bug ticket in that project's Up next. Feature: [`alert-tickets.md`](../features/alert-tickets.md); hand setup: runbook `alert-tickets.md`.

## Trust boundaries and entry points

| Entry point              | Who can reach it                 | Authn/authz                                                                                                                                                                                                                                                                                                                     | Limits                                                                                                                                                                                                                                              |
| ------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /alerts/incidents` | Internet; meant for Pub/Sub push | Google ID token: signature, issuer, audience = `PUBLIC_URL` + `/alerts/incidents`, expiry, verified `email`; the email must be exactly one enabled project's alert identity in use (`alertIdentityInUse`: the owner's own, else the prod GCP project's `ai-alerts-push` default; `"off"` or no prod project: refused), else 403 | 32 KB body (413 before parsing); 30 verified calls a minute per caller email per instance (429 before any project read); schema-checked, else 400; 5 tickets per project per 24 hours; one open ticket per policy ([R-AI-1347](risks/R-AI-1347.md)) |

## Credentials

- **Alert identity** (`alertIdentity`, project setting): a service account email in the managed project's own GCP project, not a secret. Never set (null), it is worked out from the project's `gcpProdProjectId`, which no API route writes ([R-AI-1375](risks/R-AI-1375.md), ADR-0675). Only the project owner sets it, turns it off (`"off"`, kept off) or returns it to the default (web Settings, `set_setting` or the project PATCH, each logged in the config change log). The format check accepts only `name@project.iam.gserviceaccount.com`, so a person's address can't be one.
- The push service account (`ai-alerts-push`, module `infra/modules/project-alert-channel`, AI-1348) holds no role; Pub/Sub's service agent mints its tokens. The control plane holds no credential for it. Grants: [`infrastructure.md`](infrastructure.md), [R-AI-1348](risks/R-AI-1348.md).

## Data

- The incident is untrusted. Only policy name, condition, start time, resource type, up to 10 resource labels and a monitoring console link reach the ticket or its comments: secrets and email addresses removed, backticks and control characters stripped, each field capped, the body capped at 4000 characters and marked as untrusted data for the agent.
- `config/alertTickets-{projectId}` (server only): each policy's latest ticket id and key and when it opened, at most 200 records, no incident text beyond the cleaned policy name.
