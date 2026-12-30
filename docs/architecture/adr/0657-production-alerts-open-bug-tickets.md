---
title: Production alerts open bug tickets through a Pub/Sub push entry point
status: proposed (AI-1347; accepted when its PR merges); amended by 0675 (null alert identity means the prod GCP project's default push account, "off" means none)
date: 2026-12-29
---

# 0657 — Production alerts open bug tickets through a Pub/Sub push entry point

AI-1347, first slice of AI-1346. Managed projects get an uptime check and a 5xx alert per prod service (the brief's quality bar), but an alert reaches only Andy's email. Nothing turns it into work an agent can pick up.

## Decision

- **Entry point:** a new public route, `POST /alerts/incidents`. A managed project's alert policy notifies a Pub/Sub topic; a push subscription delivers each incident with a Google ID token for its service account, audience `PUBLIC_URL` + `/alerts/incidents` (its own audience, so no scheduler or task token is valid here).
- **Who may call:** the token's verified email must equal exactly one enabled project's **alert identity**, a new project setting (`alertIdentity`, a service account email or null; owner only, like every setting). Null, no match, or more than one match: 403, nothing read past the project list. Bad, expired or wrong-audience tokens: 401.
- **Caps:** 32 KB per body (413 before parsing), 30 verified calls per caller email per instance per minute (429 before any project read; keyed by email, so another service account can't use up a project's count), at most 5 alert tickets per project per rolling 24 hours (the 5th says the cap was reached), one open ticket per project and policy. An incident over the daily cap is dropped on purpose: the push is acked (200) and logged as a warning, and no ticket opens for it later. An incident that arrives while another delivery is still opening its policy's ticket gets 503, so Pub/Sub redelivers it.
- **What it writes:** one bug ticket in Up next per open policy, or a comment on the open one (a repeat, or the alert closing). It never moves or closes a ticket and never starts a task: the dispatcher builds it under the project's usual rules.
- **Store:** `AlertTicketLedger`, one record list per project (the catch-up ledger's shape), updated in a transaction: it maps a policy to its ticket, reserves the ticket before creating it (so concurrent deliveries open one), and counts the daily cap.
- **Untrusted payload:** only policy name, condition, start time, resource type and labels (at most 10) and a console link (`https://console.cloud.google.com/` only) reach the ticket, each with secrets and email addresses removed, as one plain line in a code span, capped; the body is capped at 4000 characters.

## Consequences

- A managed project's alert becomes a ticket with no hand step beyond the one-time setup (runbook `alert-tickets.md`); `infra/` automation and log lines are later slices.
- A leaked push service account key could open up to 5 bug tickets a day in its one project; tickets cost nothing until built, and builds follow the project's own caps ([R-AI-1347](../../security/risks/R-AI-1347.md)).
- One in, one out: the setting and store replace nothing; no existing setting or ledger says who may report a project's alerts or maps alerts to tickets.
