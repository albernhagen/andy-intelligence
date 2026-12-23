---
title: Andy adds past agent tasks as task eval cases, pinned to their starting commit
status: proposed (accepted when Andy merges AI-1195's PR)
date: 2026-12-23
amends: 0456 (where recorded eval cases come from)
---

# 0530 — Andy adds past agent tasks as task eval cases, pinned to their starting commit

AI-1195, part of epic AI-938. ADR-0456 records eval cases only from fixed failures, at merge. Andy also remembers tasks, good or bad, that he wants replayed, and writing a case file by hand for each is slow.

## Decision Outcome

| What            | Decision                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Action          | "Add as eval case" on an ended agent task's page, MCP `add_task_eval_case`, and `POST /api/projects/{projectId}/runs/{runId}/eval-case`: one service method, `TaskEvalService.addCaseFromTask`. Owner only (`add_eval_case`).                                                                                                                                                                                                 |
| Which tasks     | A ticket's own build, refine or fix task that has ended. Refused with the reason: an eval task, any other step, a task without a ticket or still running, one with no recorded starting commit, and one already an active case.                                                                                                                                                                                               |
| Starting commit | A fix task: its red PR head (`fixRun.headSha`), recorded today. Any other task: the new `Run.startSha`, the commit the executor checked out, sent in its report (`RunReportRequest.startSha`, optional). Until the executor workflow sends it (a kept path, Andy's change), only fix tasks have one, and build and refine tasks are refused with that reason. No guessing from the default branch's tip: that may have moved. |
| What it holds   | The same record as ADR-0456's cases, with `source: agent_task`, the task's `step` and `runId`, the starting commit as `baseSha`, its PR when a fix task had one, and no known-good commit, failure or hidden tests (those fields are now nullable; fixed failures always set them). Id `<projectId>_task_<runId>`: one per task.                                                                                              |
| Acceptance, cap | Active at once, accepted by the owner who added it (no Autopilot step: Andy chose it). It counts in the same 20 active cases per project; the oldest retires, its reason naming the new case, and the answer's `message` names the case it replaced. The same function (`activateCase`) does this for Autopilot's acceptances.                                                                                                |
| Out of scope    | Replaying recorded cases in eval runs (the eval gate, step 5 of AI-938), hand-written case files, and the cap's value.                                                                                                                                                                                                                                                                                                        |

## Consequences

- Old stored cases read as `source: fixed_failure`, `step: build`, `runId: null` by schema defaults; no upgrader is needed.
- A reader of cases must handle a null `pullRequest` and `knownGoodSha` (the web list and the replay check do).
- The executor's report gains one optional field; the control plane accepts reports without it.
