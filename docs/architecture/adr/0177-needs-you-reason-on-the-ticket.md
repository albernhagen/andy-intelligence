---
title: A failed agent task stores why its ticket needs Andy; the executor says when the platform failed
status: proposed; amended by 0189 (every system flag stores its cause and note; none without one), 0265 (a new refine or plan task clears the flag with its reason) and 0693 (a failed fix task's reason keeps its PR's link)
date: 2026-12-01
---

# 0177 — A failed agent task stores why its ticket needs Andy

AI-444: Ticket page says why a failed task needs you and what to do. Andy, 2026-12-01, on AI-424: Onboarding baseline: "how do I know why it needs me and how do I address it?"

## Context and Problem Statement

A task that fails for good flags its ticket Needs-you (`needsAttention`). The reason was only a timeline comment, and the cause only in the task's log. The ticket page and the inbox said "Waiting for you". On AI-424 both build attempts failed at the executor's sandbox check (a platform bug), and the comment said "start it again", which could not work.

## Decision Outcome

| Topic                        | Decision                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New stored field             | `Ticket.needsYouReason` (null by default, so older documents read as before): `kind`, `step`, `runId`, `reason` (the task's own first line, at most 300 characters), `logUrl`, `at`. Additive: no schema version bump.                                                                                                                                                          |
| Kinds                        | `task_failed`: the task ran and failed, or its result was rejected. `platform_failed`: the executor failed before the agent ran. `task_lost`: a local task's runner went away.                                                                                                                                                                                                  |
| Who writes it                | Only the run service (`packages/domain/src/runs.ts`), when a failed task flags the ticket. The REST PATCH route and MCP `edit_ticket` leave the field out.                                                                                                                                                                                                                      |
| When it goes                 | A write of `needsAttention` without a reason clears it (`applyTicketChange`, shared by every adapter): the flag was cleared, or the system flagged the ticket for another cause. Only a person writing the same value again (an edit that resends the flag) keeps it. Dispatching another task for the ticket clears it too. Readers ignore it while the ticket is not flagged. |
| New report field             | `RunReportRequest.platformFailure` (optional boolean). The executor workflow sets it on a failed report when the sandbox check failed, a setup step failed before the agent ran, the run context could not be fetched, or the credential is missing.                                                                                                                            |
| What a platform failure does | Changes only the words: "not your ticket's fault; the platform needs a fix", and no restart button. The retry policy is unchanged (one automatic retry, then Needs-you).                                                                                                                                                                                                        |
| One set of words             | `needsYouAdvice` (`packages/domain/src/needs-you-reason.ts`) gives the headline, reason and next step to the ticket page, the inbox, the Needs-you email and MCP `status` / `list_needs_me`.                                                                                                                                                                                    |

### Consequences

- Good: the ticket, the inbox row and MCP say why and what to do without opening the timeline or the log.
- Good: a platform failure no longer tells Andy to restart a task that will fail the same way.
- Bad: `reason` is the task's own text, so untrusted. It is cut to one line, stored as data and shown as plain text only.
- Bad: `platformFailure` is the executor's claim. It arrives over the same authenticated report as the status, and can only change what the ticket says.
- Not done: failures of plan-installed packages stay `task_failed` (the plan named them); the local runner does not send `platformFailure` yet.
