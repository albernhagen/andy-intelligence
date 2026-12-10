---
title: Autopilot moves move-to-Done flags, and no flag stays up without a reason
status: proposed
date: 2026-12-10
amends: 0177 (a new refine or plan task clears the flag with its reason), 0189 (no write may drop a flag's reason and leave the flag), 0258 (Autopilot also moves Verifying flags)
---

# 0265 — Autopilot moves and reasonless flags

AI-719, epic AI-716. Some Needs-you causes have one action: move the ticket to Done (`CAUSE_RULES` action `move`). On Dec 10 MEDI-15 also sat in Needs-you as "Waiting for you" with no reason: starting its plan task dropped the old failed-task reason but left the flag (ADR-0177's dispatch rule), and the tracker only refused a flag raised without a reason, not one left without it.

## Decision Outcome

| What                 | Decision                                                                                                                                                                                                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which flags it moves | `verifying_stuck`, `verifying_moved_by_hand` and `verify_cap`, while the ticket is in Verifying. Each already told Andy to move it to Done if live; nothing checks it further.                                                                                                |
| `todo`               | Left for Andy with the new ask reason `hand_step`: a `todo` is a step only he does by hand (an App grant, a Terraform apply, a secret), and several close themselves once done. The ticket asked for `todo` too; moving it would hide undone work.                            |
| How                  | A plain Verifying → Done move as `autopilot` (no force, so no new entry in `AUTOPILOT_ACTIONS`), once per flag, inside Autopilot's caps. It runs on every `AutopilotTasks.pass` (deploy, commit on main, task end) and right after the 2-hour Verifying check flags a ticket. |
| Undo                 | Moves the ticket back to Verifying (forced, as Andy) and puts its flag back; Autopilot leaves that ticket to Andy from then on. Refused once the ticket left Done.                                                                                                            |
| Reasonless flags     | Each pass (Autopilot on) reads the flagged tickets with no stored reason: a flag a person raised stays; open questions become its reason; any other is cleared, with a comment saying a task is working on it or nothing waits on Andy. At most 50 a pass.                    |
| Root cause           | A refine or plan task's dispatch now clears the flag with its reason (open questions stay the ask). The tracker refuses a system, agent or Autopilot write that drops a reason and leaves the flag up, and Autopilot counts as non-person for every ADR-0189 check.           |

### Consequences

- Good: tickets stuck in Verifying stop waiting on a click that only confirms Done; nothing shows "Waiting for you" without saying why.
- Bad: a merged change that never deployed can reach Done unverified; the comment and log say so, and Undo puts it back.
- Risk: [R-AI-719](../../security/risks/R-AI-719.md).
