---
title: Quota failures restart after the quota reading shows the reset, and builds that time out twice go back to refine
status: proposed
date: 2026-12-20
amends: 0237 (its "not decided here" on `quota` and `timeout`), 0258 (a quota failure waits for the reset instead of a change; a new action kind)
---

# 0326 — Quota and timeout failures retry later

AI-869. ADR-0237 left two causes with one blind retry, then Needs-you. A `quota` failure (the usage limit) fixes itself when the limit resets, so Andy pressing Start again only works after the reset. A `timeout` on both attempts usually means the ticket is too big, which a restart repeats.

## Decision Outcome

Both are Autopilot rules (`AutopilotTasks`, `packages/domain/src/autopilot-tasks.ts`), so each action is logged with Undo, inside Autopilot's switch and its caps (10 a project a day, 5 a pass). The watchdog's one immediate retry is unchanged.

| Cause                        | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quota`, flagged after retry | Autopilot starts the task again (`restart_task`) once the Claude subscription's quota reading shows the limit reset after the failure (`quotaResetSince`: no window at the pause level, and a window whose reset time passed after the failure, or a fresh reading taken after it below the warn level; one merely under the pause level is not enough, since readings lag the limit). Not after a deploy or a commit: those don't lift a limit. While a reset is ahead, each pass queues one `autopilot_retry` check a minute after it, so the restart comes even when nothing else wakes the project. No readings: it waits for Andy. |
| `timeout` on both attempts   | A cloud build whose last attempt (`attempt` ≥ `MAX_RUN_ATTEMPTS`) timed out goes back to Up next (`send_back_timeout`) with `sentBackReason` asking refine to narrow or split it. Only where auto-refine is on; otherwise it waits for Andy as before. Never restarted after a change.                                                                                                                                                                                                                                                                                                                                                  |
| Past the limit               | A quota restart is once per ticket per 24 hours (the existing `restart_task` rule): failing again leaves the ticket flagged with the cause and a comment (`restarted_once`). A timeout send-back is once per ticket, ever: timing out twice again leaves it flagged with the cause, "Why you" says `sent_back_once`. With auto-refine off, "Why you" says `timed_out` (refine it by hand or turn auto-refine on).                                                                                                                                                                                                                       |
| Undo                         | As ADR-0258: a restart cancels its task while it runs; a send-back moves the ticket back to its stage with its flag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

New contract values (additive): action kind `send_back_timeout`, ask reasons `waits_for_quota` ("Why you" on a quota failure still waiting) and `timed_out` (a build that timed out twice where auto-refine is off).

### Consequences

- Good: a usage-limit failure resumes on its own after the reset, day or night; a ticket too big to build in time goes to refine without Andy.
- Bad: a `quota` cause from GitHub's API limit or a provider overload is not in the Claude quota reading; it restarts once a 5-hour window's reset passes after the failure, or sooner when a reading taken after it is below the warn level: a few hours late at most.
- Bad: one more automatic task per quota failure; the once-a-day rule, Autopilot's caps and every run and spend cap bound it.
- Risk: no new trust boundary; restarts are automatic starts under the same caps as ADR-0258 ([R-AI-718](../../security/risks/R-AI-718.md)).
