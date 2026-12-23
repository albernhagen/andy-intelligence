---
title: A platform PR that changes the harness starts its own task eval run
status: proposed (accepted when Andy merges AI-884's PR); amended by 0482 (only a change to a replayed step's procedure or schema starts a run)
date: 2026-12-21
amends: 0245 (who starts a run), 0327 (PR runs), 0389 (where a run's procedures come from)
---

# 0401 — A platform PR that changes the harness starts its own task eval run

AI-884. Every harness or prompt change should be scored without anyone remembering to start a run. Until now only the owner (or the weekly model refresh) started a run, and a PR run (ADR-0327) had no way to start.

## Decision Outcome

| What          | Decision                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger       | The signed GitHub webhook, first delivery only, on `pull_request` `opened`, `reopened`, `ready_for_review` and `synchronize`. Started by `system`, not the owner.                                                                                                                                                                                                                                                         |
| Which PRs     | The platform repo's own PRs: open, not a draft, not from a fork, into the default branch.                                                                                                                                                                                                                                                                                                                                 |
| Harness paths | A changed (or renamed-from) path matching `platform/procedures/**`, `platform/evals/**`, `.github/workflows/claude-executor.yml` or `scripts/executor-*` (`HARNESS_PATHS` in `packages/domain`). A changed-file list the code host cut short counts as a match.                                                                                                                                                           |
| What runs     | Every case (up to 5), with `TaskEvalRun.pullRequest` the PR and `harnessSha` its head. Each eval task gets the head as `procedureSha`, so the step procedure and result schema come from it, as in a branch run (ADR-0389). The cases, executor workflow, profile, scripts, graders and callback checks stay main's.                                                                                                      |
| One at a time | The existing limit: one run in flight. An event during a run adds the PR to that run's `waitingPullRequests` (new field, at most 5, no repeats). When the run ends, the first waiting PR, read again from the code host, that still qualifies starts on its newest head; the rest move to the new run. If another run started first, they all wait on that one. A head that already has a run starts nothing.             |
| Per-PR cap    | A PR starts at most 3 runs in 24 hours (`TASK_EVAL_LIMITS.prRunsPerDay`, ADR-0191): pushes past that start nothing until the oldest run is a day old.                                                                                                                                                                                                                                                                     |
| Quota         | No run starts at the 80% quota reserve; PRs waiting on a run that ends there are dropped, and their next push starts them.                                                                                                                                                                                                                                                                                                |
| Baseline      | As ADR-0327: a PR run is compared with main's newest run and becomes main's when it passed and its PR merged at the head it tested. New: a PR run whose PR changed none of the files it reads from the head (`platform/procedures/<step>.md` and `<step>.schema.json` for the steps the cases replay: build, refine, fix), or whose file list was cut short, gets `testsChange: false` and never becomes main's baseline. |

### Consequences

- Good: each harness PR gets a score on its newest head with no one starting it, inside the existing caps (one run, 5 cases, quota reserve).
- Bad: only the step procedure and schema come from the head. A PR that changes only `platform/evals/**`, the executor workflow or `scripts/executor-*` runs main's versions of those, so its score measures main's harness; that run is kept out of main's baseline (`testsChange: false`). Running a PR's own executor needs the agent tool to run a PR's commit, which is still not built.
- Bad: a PR waiting when the quota reserve is reached is dropped until its next push.
- Risk: any same-repo PR author, an agent included, now starts a run whose step procedure is that PR's unreviewed text, without the owner. See [R-AI-884](../../security/risks/R-AI-884.md).
