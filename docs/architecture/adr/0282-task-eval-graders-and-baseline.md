---
title: Task evals are graded by the project's checks with hidden tests and a cheap-tier criteria judge, against the last run on the same routes
status: proposed; amended by 0327 (the baseline is the newest main run on the same routes); amended by 0482 (a reported blocker no longer fails a graded case; a case may name its own checks)
date: 2026-12-10
amends: 0245 (a case passes when its task finished with no failure, cap or blocker)
---

# 0282 — Task eval graders and baseline

AI-701: Grade task evals (epic AI-667, follow-up to ADR-0245 and the AI-672 spike). ADR-0245 left the result provisional: a case passed when its task finished. A task that finished with broken code, or a refine whose criteria missed the point, still passed, and nothing said whether a run was better or worse than the last one.

## Decision Outcome

| What     | Decision                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where    | Graders run in the executor's agent job, after the agent and before the report: the control plane can't run tests. The context's `eval` carries their inputs (`knownGoodSha`, `hiddenTests`, `criteria`, `judgeModel`), checked again in the context job. The grades join the report as `evalGrade` (`TaskEvalGrade`) and are stored on the run.                                                                             |
| Checks   | Build and fix: the case's hidden test files are written into the workspace from `knownGoodSha` (on the default branch's history), read from the pre-agent copy of .git, over whatever the agent left there; a path through a symlink is refused. Then the project's check commands run in the sandbox exactly as a sync's do (ADR-0083, ADR-0240), with each passed command logged so the grade names the first that failed. |
| Judge    | Build and refine with criteria: a cheap-tier subscription model on Claude Code (the first such route in the project's `cheap` tier; none: no judge, and the case fails saying so). No tools, two turns, structured output, one mark per criterion. It reads only the build's patch or the refined ticket, fenced as untrusted data, after the workspace is reset to the clean commit (`platform/procedures/eval-judge.md`).  |
| Refine   | The refined ticket must also come back `ready` and meet the Definition of Ready (`checkDor`), checked by the control plane.                                                                                                                                                                                                                                                                                                  |
| Pass     | A case passes when its task finished with no failure, cap or blocker, and every grader that applies to its step ran and passed: build checks and all criteria, refine all criteria, fix checks. A grader that should have run and didn't fails the case.                                                                                                                                                                     |
| Baseline | A finished run's `verdict` compares it with the newest other finished run of the same cases on the same models and effort levels (`routeKey`). It fails when the pass rate drops more than 10 points or the cost per passed case rises more than 25% (the spike's thresholds, `TASK_EVAL_THRESHOLDS` in the domain). The first such run has no baseline and becomes the next one's.                                          |
| Money    | Unchanged: subscription only. The judge and the check run use the subscription credential; the judge is capped at two turns.                                                                                                                                                                                                                                                                                                 |

### Consequences

- Good: a case passes only on work that the project's checks and hidden tests accept and that meets its criteria.
- Good: each run says whether it got better or worse than the last on the same routes.
- Bad: an eval build's agent job can take up to 95 minutes (agent, checks, judge).
- Bad: the judge is a model; its marks can be wrong. It never decides anything outside the eval.
- Risk: [R-AI-701](../../security/risks/R-AI-701.md).
