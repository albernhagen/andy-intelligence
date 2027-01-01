---
title: The Tolerance drops one level when a weekly outcome number crosses its line
status: superseded by 0778 (Tolerance guard and its review removed, AI-1543); was proposed
date: 2026-12-24
amends: 0428 (the Tolerance can now be lowered by the system, never raised)
---

# 0567 — The Tolerance drops one level when a weekly outcome number crosses its line

AI-1069. The weekly outcome numbers (AI-1067) show whether agent work holds up, but nothing acted on them. When a project's quality slips, its Tolerance should tighten on its own, and Andy should see one inbox row saying why with a button to undo it.

## Decision Outcome

| What       | Decision                                                                                                                                                                                                                                                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lines      | Agent PRs merged with no hand commit at least 60%; fix tasks per merged PR at most 1.5; post-deploy check failures at most 2; reverts at most 1. A number with no value never crosses. Time to merge and cost have no line.                                                                                                   |
| One level  | Size first (any, L, M, S), then risk (high, medium, low), then confidence (low, medium, high). Lowest: size S, low risk, confident.                                                                                                                                                                                           |
| When       | On the weekly review pass, for each project's latest finished UTC week, at most 20 projects a pass.                                                                                                                                                                                                                           |
| Data model | `Project.toleranceDrop` (domain-written, never a setting): the checked `week`, `at`, `previous` (the Tolerance from before the open row's first drop; null once restored; kept across a drop whose row was never linked), `lowered` (the Tolerance the drops left) and `ticketId` (the open row). Additive, defaults to null. |
| Once       | The drop and its week are written in one atomic project write that refuses when that week already ran or the Tolerance changed since the read. So at most one drop per project per week, even when the check runs twice.                                                                                                      |
| Row        | A flagged chore ticket, cause `tolerance_lowered`, naming each number, its value and its line. A later week's drop while it is open updates the same row. At the lowest level nothing drops and the row still shows.                                                                                                          |
| Restore    | Owner only (`change_project_settings`); sets back `previous` and moves the row's ticket to Done, only while the project still has `lowered` and the drop is this row's (atomic); otherwise refused, nothing changes. Autopilot never presses it: only Andy loosens a Tolerance.                                               |

### Consequences

- Good: a slipping project holds more work for Andy without him watching the dashboard.
- Bad: a skewed number (a read cap) can tighten it for nothing; one press of Restore undoes it.
- Risk: [R-AI-1069](../../security/risks/R-AI-1069.md).
