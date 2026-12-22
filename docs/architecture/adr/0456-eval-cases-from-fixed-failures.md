---
title: Fixed failures become task eval cases, capped per project
status: proposed (accepted when Andy merges AI-944's PR)
date: 2026-12-22
amends: 0245 (where eval cases come from)
---

# 0456 — Fixed failures become task eval cases, capped per project

AI-944, step 4 of epic AI-938. The task eval set had 5 hand-picked cases and none came from a past failure. The tickets that failed and were then fixed are the work most worth replaying.

## Decision Outcome

| What          | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| When          | A PR linked to a ticket merges into its repo's default branch, and the ticket had a failed build or a fix task (eval tasks don't count). Recorded at the merge, the step that moves the ticket toward Done, because the merge commit is the known-good one. One case per ticket.                                                                                                                                                                                                              |
| What it holds | The PR's base commit (from the webhook), the merge commit (known good), the test files the PR added or changed (at most 20), what failed, and a state: candidate, active, dropped or retired, with the reason.                                                                                                                                                                                                                                                                                |
| Replay check  | Each test is read at the base commit. No test file left, or every test the same there: the failure can't be shown at the base commit, so the case is dropped with that reason. Running the tests is left to the eval gate (step 5).                                                                                                                                                                                                                                                           |
| Who accepts   | Autopilot, when on for the project. Off: the candidate waits. A waiting candidate (Autopilot off, or the repo unreadable or its file list cut short) is checked again by each later merged ticket in the project, at most 3 per merge; a settled case (active, dropped, retired) never is. `acceptedBy: autopilot` on the case is the only record of the acceptance: it is not in Autopilot's action log and doesn't count toward its daily cap, since it spends nothing and deletes nothing. |
| Cap           | At most 20 active cases per project; accepting one retires the oldest. Reads capped (50 listed, 100 active per project read, 2 file reads per test). Not transactional: two merges at once each retire the oldest cases beyond 20 from what they read, so the set can briefly hold one extra case until the next acceptance trims it; retiring is idempotent.                                                                                                                                 |
| Storage       | A new server-only collection behind the existing task eval store port, keyed `<projectId>_<ticketKey>`. Owner-only reads, as the runs.                                                                                                                                                                                                                                                                                                                                                        |

## Consequences

- The eval gate (step 5) gets a growing, capped set per project to run.
- The replay check is a file comparison, cheap and money-free; a case it keeps may still fail to reproduce once the gate runs it.
- The 5 hand-picked case files are unchanged.
