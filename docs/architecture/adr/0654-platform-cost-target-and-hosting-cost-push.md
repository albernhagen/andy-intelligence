---
title: The platform's $20 a month target and its hosting cost push
status: proposed (AI-1351; accepted when Andy merges its PR)
date: 2026-12-29
amends: 0028 (GCP cost guardrails: budget $25 → $10, image retention), 0129 (spend caps sit under one platform target)
---

# 0654 — The platform's $20 a month target and its hosting cost push

AI-1351. Andy (2026-12-29): the whole platform should cost about $20 a month, hosting plus every model call the platform makes, with the development agents on the subscription left out. Measured December: models $6.42 (spend ledger), Google Cloud $4.70 (billing report), email $0. Nothing held it there: the model caps allowed $50 a month, the hosting budget only emailed at $25, and stored images grew with each deploy.

## Decision

1. **One target, two halves.** `PLATFORM_MONTHLY_TARGET_MICRO_USD` ($20) is a code constant beside the spend caps, shown, not enforced. Models: the global caps are set to $10 a month, $2 a day, $0.50 a call (a setting, Dec 29: a call reserves the per-call cap against the day's room, so it must sit well under the daily cap). Hosting: the `infra/billing` budget defaults to $10 (alerts at $5, $9, $10, $15, and $10 forecast); the kill switch stays opt-in.
2. **Images:** the control plane's registry keeps the 10 newest images and deletes the rest after 7 days. Prod's `release-` tags no longer keep every release (they kept ~25 GiB). Managed projects' `project-env` retention is unchanged.
3. **Hosting cost reaches the app by push.** The budget always publishes its status to `budget-notifications` (it did only with the kill switch on). A push subscription in `infra/control-plane` POSTs each message to `/jobs/budget-notification` with an OIDC token for the `budget-push` service account (no roles), checked like the scheduler jobs. The API keeps the latest report (`settings/hostingCost`; an older month or an earlier report never replaces it). The Spend panel and MCP `get_spend` show "This month: $X of $20", models and hosting apart; hosting not reported this month shows as such, never $0.

## Why push, not a read

Reading cost from the Billing API would need a billing-account role for the runtime service account, a far wider grant than an identity with no roles that can only call one route. A BigQuery billing export costs money and needs a dataset. The budget's own messages are free and already exist.

## Consequences

- New entry point: `/jobs/budget-notification` (internet-reachable; OIDC-checked; ≤ 30 calls an hour per instance; 16 KB body; stores three numbers). R-AI-1351.
- `infra/control-plane` owns the topic and the subscription; `infra/billing` names the topic by its id and holds Cloud Billing's publisher grant. The grant is an access change, so both roots apply in `terraform-apply.yml`'s approval run, `infra/control-plane` first, and the topic exists when the budget names it.
- A rollback reaches the newest 10 images, or 7 days back if more.
