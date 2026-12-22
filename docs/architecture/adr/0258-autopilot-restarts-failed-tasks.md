---
title: Autopilot restarts a failed task once after a deploy or a commit on main, and ends builds that found nothing to change
status: proposed; amended by 0265 (Autopilot also moves Verifying flags), 0326 (quota failures wait for the reset; timeouts go back to refine)
date: 2026-12-10
amends: 0247 (`AUTOPILOT_ACTIONS` gains `start_run` and `force_move`; Autopilot acts on failed tasks)
---

# 0258 — Autopilot on failed tasks

AI-718, epic AI-716. The Dec 10 audit found 9 failed tasks in Needs-you whose only action was "Start again": 3 refine results rejected by a deploy-order race that a restart now fixes, and 4 builds that opened no PR because nothing needed changing. None needed Andy's judgement.

## Decision Outcome

| What              | Decision                                                                                                                                                                                                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which tasks       | A ticket flagged as a failed refine, plan or build task (`task_failed`), not the platform's fault (ADR-0236), not lost, not cancelled or Done. Platform failures keep waiting on their platform fix (ADR-0237).                                                                                                                              |
| When it restarts  | Only after something changed since it failed: a succeeded deploy of the platform (every enabled project with Autopilot, at most 20) or of the project, or a commit on the project's main branch (a merged platform fix is both). A restart with nothing changed would repeat the failure.                                                    |
| How               | An automatic start (`RunService.start`, not Andy's): the per-ticket run caps, the dials and the spend caps all hold. At most one Autopilot restart per ticket per 24 hours, inside Autopilot's 10 a day and 5 a pass. If the start is refused, the log slot is given back and the ticket stays flagged.                                      |
| Failed again      | The ticket stays in Needs-you; when its task ends, it gets one comment with `AUTOPILOT_ASK_TEXT.restarted_once`, and Autopilot does not restart it again that day.                                                                                                                                                                           |
| Nothing to change | A build with a valid result, no PR and no branch. A manual update (ADR-0204) whose done check passes moves to Done (`force_move`). Any other goes back to Up next with a `sentBackReason`, once per ticket, and only where auto-refine is on; else it waits for Andy as before. Checked after every task ends, without waiting for a change. |
| Who acts          | `autopilot` may now also `start_run` and `force_move`; nothing else changes. Undo stays owner only.                                                                                                                                                                                                                                          |
| Undo              | A restart: its task is cancelled while it runs (refused once it ended: the result is on the ticket). A move: the ticket goes back to its stage. Either way its Needs-you reason is put back, and Autopilot leaves that ticket to Andy from then on.                                                                                          |

### Consequences

- Good: failed tasks a deploy or fix settled restart without a click; builds with nothing to do stop waiting for Andy.
- Bad: a restart spends one more task on a ticket that may fail again; the one-a-day rule and the caps bound it.
- Bad: "no PR and no branch" can also be a push that failed before the branch existed; the send-back goes to refine, which reads the ticket again, and Undo puts it back.
- Risk: [R-AI-718](../../security/risks/R-AI-718.md).
