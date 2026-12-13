---
title: Work that follows Andy's decision runs in the background
status: proposed
date: 2026-12-13
---

# 0300 — Work that follows Andy's decision runs in the background

AI-893, epic AI-892. Andy (Dec 13): after he accepts a milestone interview he waits while 10 to 40 tickets are created, one write at a time, before he can move to the next task. His part was done at the click.

## Decision Outcome

| What          | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The rule      | When an action ends Andy's part of a task (approve, accept, decide), the API checks it, records the decision, queues the rest and returns at once. The page shows the rest's progress and its result; Andy can leave. Steps where he keeps working in the same view (a chat turn, answering a question, a redraft) stay synchronous or streamed.                                                                                                        |
| How it queues | A named task on the existing `run-watchdog` Cloud Tasks queue (no new infrastructure). Cloud Run throttles CPU after a response (`cpu_idle`), so work after the response is not reliable; the queued call is its own request with full CPU.                                                                                                                                                                                                             |
| Shape         | The resumable claim each of these actions already has: the click writes the claim (for the interview: `accept.queuedAt`), queues `QueuedCheck` kind `interview_accept`, and answers `202` with `queued: true`. The callback `POST /projects/{p}/milestones/{m}/accept-finish` (invoker OIDC token) runs the existing accept as the actor who clicked. A failure answers 500, so the queue retries; the accept resumes and never creates a ticket twice. |
| Progress      | A queued accept counts as running for 5 minutes (`MILESTONE_ACCEPT_QUEUED_MS`) or while a worker's lease is live; the milestone page, roadmap and workflow strip show "Creating the proposal's tickets: X of Y". After that it shows the existing "stopped part way: Accept again".                                                                                                                                                                     |
| No queue      | Local runs, tests, or a queue call that fails: the work runs inline, as before.                                                                                                                                                                                                                                                                                                                                                                         |
| MCP           | The same service, so `milestone_interview_accept` returns `queued` too; `milestone_interview` shows `accepting`.                                                                                                                                                                                                                                                                                                                                        |
| First slice   | Milestone interview accept. Epic breakdown approval (AI-894), project plan approval (AI-896) and the actions that open a PR (AI-897) follow the same shape.                                                                                                                                                                                                                                                                                             |

### Consequences

- Good: Andy moves on in about a second; the tickets appear while he works elsewhere.
- Good: a fresh queued claim skips the full-project scan for half-made tickets, so the common path reads less.
- Bad: one more public callback route; a second of delay before tickets exist; if the queue gives up after its retries, the page shows "stopped part way" and Andy clicks Accept again.
- Risk: [R-AI-893](../../security/risks/R-AI-893.md).
