---
title: The merge check skips review runs that finished before a recorded deferral
status: proposed (accepted when Andy merges AI-1235's PR), amended by 0705 (skipped review runs)
date: 2026-12-25
amends: 0481 (MCP merge_pr and the web Merge button now honour the deferral too)
---

# 0585 — The merge check skips review runs that finished before a recorded deferral

AI-1235. The merge check counted every adversarial review run on a PR's head, so that re-running a review can't clear a real failure. After the platform moved a head's findings to follow-up tickets (ADR-0481), the run that failed before the move kept the PR at "checks failed" with no task working on it (PR 1152, Dec 24). ADR-0481 also accepted that `merge_pr` and the Merge button still count the moved findings.

## Decision Outcome

| What      | Decision                                                                                                                                                                                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rule      | When the build run's `prFix.deferral` names the current head, lists at least one ticket and has a readable time, `assessChecks` judges only `adversarial-review` runs that completed after that time. No run since then: pending.                                |
| Kept      | No deferral, another head, no ticket or an unreadable time: every run counts. A run with no completion time still counts. The security review and CI (newest run, AI-1090) are unchanged.                                                                        |
| Callers   | The gate (`gate-service.ts`) and `PullRequestMerger` (MCP `merge_pr`, the web Merge button, the queue's judge) read the deferral from the PR's build run, matched as the gate matches it. Both also pass it to the open-findings count, as the gate already did. |
| Not a run | A PR with no build run (sessions, Dependabot, the App) has no deferral, so every run counts, as before.                                                                                                                                                          |

### Consequences

- Good: a deferred PR merges on its own (or by Andy's click, for a protected path) once its labelled review passes; nothing sits idle.
- Good: the gate and Andy's Merge button give the same answer for the same head.
- Bad: `PullRequestMerger` now reads one build run per evaluation (one Firestore read).
