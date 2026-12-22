---
title: "The `task-evals` check reports without holding PRs until Andy turns holding back on"
status: proposed (Andy chose this on 2026-12-22; accepted when he merges AI-1146's PR)
date: 2026-12-22
amends: 0470 (the required check no longer holds a PR), 0427 (what the check's states mean)
---

# 0480 — The `task-evals` check reports without holding PRs until Andy turns holding back on

AI-1146. After ADR-0470 made `task-evals` a required check, eval runs held every PR that changed an agent file. Runs on Dec 22 took 47 to 69 minutes, PRs queued one run at a time, and no run passed more than 1 of 5 cases, so the gate couldn't tell a good change from a bad one. Andy chose (Dec 22) to keep the runs and their reports but stop holding PRs while the evals are fixed, and to be asked again before they hold PRs.

## Decision Outcome

| What         | Decision                                                                                                                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Switch       | `TASK_EVALS_HOLD_PRS` in `packages/domain/src/task-eval-report-only.ts`, `false`. Turning it on is a code change in a PR Andy approves.                                                                                                                                    |
| Check states | Every `task-evals` check is posted completed. In progress or waiting: neutral, titled "(not holding this PR)", saying the result replaces it when the run ends. A failed or skipped result: neutral, same title and text plus "(not holding this PR)". Success: unchanged. |
| Ruleset      | `main` still requires `task-evals` (ADR-0470). Neutral passes a required check, so no ruleset edit now and none when holding returns.                                                                                                                                      |
| Runs         | Unchanged: harness PRs still start runs, which still score, compare with main and post their result on the PR head.                                                                                                                                                        |

### Consequences

- Good: PRs that change agent files merge on their other checks; nothing waits on a 47 to 69 minute run.
- Good: the score still shows on the PR, so Andy and reviewers can read it.
- Bad: an agent's PR (`agent/`, `claude/`, `<KEY>/`) can merge an agent tool change that scored worse, or wasn't measured. R-AI-945 is open again until holding returns.
