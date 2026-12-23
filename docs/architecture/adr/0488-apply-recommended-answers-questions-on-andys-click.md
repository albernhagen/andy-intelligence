---
title: Apply recommended answers open questions with their recommended option on Andy's click, with Undo
status: proposed (accepted when Andy merges AI-1053's PR)
date: 2026-12-23
amends: 0317 (a new Do all group that isn't one of Autopilot's rules), 0428 (an Andy-asked answer action next to Autopilot's own)
---

# 0488 — Apply recommended answers open questions with their recommended option on Andy's click, with Undo

AI-1053. The inbox's decisions (AI-1051) list each ticket with open questions as its own decision, though many questions already carry a recommendation that is one of their options. Andy answers them one click at a time, and an answer has no Undo. Do all (ADR-0317) settles routine groups in one click with Undo, but questions were always left to him, because the answer decides what gets built.

## Decision Outcome

| What     | Decision                                                                                                                                                                                                                                                                                                                                                              |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Group    | A new Do all group, `questions`, button Apply recommended. It covers open questions whose recommendation (or older suggested answer) equals one of their options, on tickets that are not archived, not epics and in Backlog or Ready. The inbox shows them as one decision, "N questions with a recommended answer".                                                 |
| Who      | Only Andy's click answers, as his own answer (`answeredVia` ui or mcp), never as `autopilot`. Autopilot gets no new rule: its own answers stay under the Tolerance (ADR-0428).                                                                                                                                                                                        |
| Preview  | The preview lists at most `DO_ALL_MAX` (20) questions with the answer each gets and a fingerprint of the question; a run answers only the listed ids, skips one answered since, whose fingerprint changed, or sent without its fingerprint, and refuses a row in a project the caller may not answer in. One failure doesn't stop the rest.                           |
| Log/Undo | Each answer is one `answer_recommended` action in the project's Autopilot log, on the question's ticket, `askedBy` Andy. Undo reuses ADR-0428's: the question opens again, the ticket goes back to Backlog with its flag as it was; refused once its build started.                                                                                                   |
| MCP      | `act_on_group` with group `questions` runs over MCP, unlike `merge` (ADR-0157). A Claude session on Andy's sign-in can already answer any question one at a time with `answer_question`; this adds no reach, only a cap of 20 per call, a required fingerprint per question and an Undo in the log. A merge has no Undo, which is why Merge all stays in the web app. |

### Consequences

- Good: a pile of recommended answers is one decision and one click, each answer still visible and undoable.
- Good: no new store, port or permission: the Do all routes, the Autopilot log and the existing answer and Undo paths carry it.
- Bad: Andy can accept answers he didn't read one by one; the preview shows each question and answer, and Undo reopens it until the build starts.
- Bad: an answered ticket's Undo marks the ticket as undone in the log, so Autopilot's own Tolerance answers leave that ticket to Andy afterwards.
