---
title: Scorers grade a sample of agent tasks against rubric docs, under a daily cap
status: proposed (accepted when Andy merges AI-1256's PR)
date: 2026-12-26
---

# 0606 — Scorers grade a sample of agent tasks against rubric docs, under a daily cap

AI-1256. Task evals (ADR-0245) replay a fixed set of past tickets; they say nothing about the quality of everyday agent tasks. Grading every task with a model would double the model calls, so a sample is graded. This ADR settles what a grade is, which tasks get one, and the cap. Running a scorer is a later ticket.

## Decision Outcome

| What        | Decision                                                                                                                                                                                                                                                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Grade       | `ScorerGrade` (`packages/contracts/src/entities/scorers.ts`): scorer id, the rubric's label, a score from 0 to 1, the rubric's pass mark, passed, and reasoning of at most 500 characters.                                                                                                                                    |
| Scorers     | Three rubric docs in `platform/procedures/scorers/`: `code-quality.md` (build and fix tasks), `efficiency.md` and `procedure-compliance.md` (every step). Each lists its labels and pass mark. Eval tasks are never sampled: they have their own graders.                                                                     |
| Sample      | A project setting, `scorerSampleRate`, a whole percent from 0 to 100, default 25, so a managed project gets scorers with no setup step. When a task starts (its first context call), a random number in [0, 1) below the rate samples it.                                                                                     |
| Cap         | At most 20 tasks per project in a rolling 24 hours get scorers (ADR-0191: each scorer is a model call on automatic spend). A sampled task past the cap gets no scorers and its decision records `capped: true`, logged as a warning. A count that can't be read, or a read cut at 200 ended tasks, counts as the cap reached. |
| Handoff     | The decision (`sampled`, `scorers`, `capped`) is stored on the run as `scorerSampling` and sent in the task's context (`RunContextResponse.scorers`). Made once: a repeated context call returns the stored decision.                                                                                                         |
| Grades back | The report's optional `scorerGrades`, read leniently like `evalGrade`: a grade that doesn't parse, or from a scorer the task wasn't given, is dropped, never a rejected report. Stored as `Run.scorerGrades`, default empty.                                                                                                  |

## Consequences

- Old runs and projects parse unchanged: `scorerSampling` defaults to null, `scorerGrades` to empty, `scorerSampleRate` to 25.
- The cap is checked at start without a lock, so two tasks starting at the same moment can both pass it: the cap can be passed by the tasks in flight at once (at most the agent-task cap, 8).
- No scorer runs until the executor reads `scorers` from the context (a kept path, `.github/`, Andy's change) and a scorer ticket lands. Until then a sampled task's decision is recorded and nothing is graded or spent.
