---
title: The control-plane App reads Dependabot alerts (read-only) so Needs-you lists open high and critical alerts, read on demand and capped
status: accepted
date: 2026-12-03
---

# 0193 — Dependency alerts in Needs-you

AI-498: Show high/critical Dependabot alerts in Needs-you. Follow-up to AI-487: alerts sat open for days because nothing surfaced them.

## Context and Problem Statement

Dependabot opens security alerts on project repos, but nothing in Andy Intelligence showed them. Reading them needs a new grant on the control-plane GitHub App credential ("Dependabot alerts: read", API name `vulnerability_alerts`).

## Considered Options

| Option                                                     | Consequences                                                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| A. Rely on GitHub's own emails                             | No new grant. Alerts stay out of the inbox, which is how AI-487's went unnoticed.                 |
| **B. App reads alerts on demand, cached per repo, capped** | One read-only grant Andy gives by hand. Nothing stored; no email for a new alert until it's read. |
| C. `dependabot_alert` webhook stores alerts                | Live, could email. New stored data and an event subscription; more to build and secure.           |

## Decision Outcome

B.

- **Grant:** `vulnerability_alerts: read` in `APP_PERMISSIONS`; an existing App gets it by hand (runbook `github-app.md` §9). Installation tokens stay in the Cloud Run service; tokens issued to CI don't get it.
- **Reads:** open high and critical alerts only, on registered project repos only (`DependencyAlertsReader`). Caps (ADR-0028): 20 repos per read, one page of 100 alerts per repo, a repo's answer reused for 15 minutes per instance (a failure or a missing connection for 1 minute).
- **Needs-you rule (ADR-0189):** every alert, and every repo that can't be checked, carries a headline and a next step. Not counted in the header number, like "Waiting for your merge".
- **Data:** none stored. Advisory text is the host's: shown as plain text, never obeyed.
- Risk: [R-AI-498](../../security/risks/R-AI-498.md).
