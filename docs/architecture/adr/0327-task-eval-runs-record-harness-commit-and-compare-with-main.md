---
title: Task eval runs record the platform commit they ran with, and every run is compared with main's newest run
status: proposed (accepted when Andy merges AI-882's PR)
date: 2026-12-20
amends: 0282 (the baseline row)
---

# 0327 — Task eval runs record their platform commit and compare with main

AI-882. To score a PR that changes the agent tool's procedures or prompts, an eval run must say which platform commit it tested and compare itself with `main`. Under ADR-0282 a run's baseline was the newest other finished run on the same routes, whatever commit it ran with, so a PR run could become the next PR run's baseline.

## Decision Outcome

| What              | Decision                                                                                                                                                                                                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform commit   | `TaskEvalRun.harnessSha`: the platform repo's default-branch tip when the run starts, the ref the executor workflow runs from. Null when the code host can't say; the run still starts.                                                                                                               |
| PR runs           | `TaskEvalRun.pullRequest`: the platform PR a run tested; null for a main run. Starting a PR run needs the executor to run a PR's commit, which is not built yet: today every run is a main run.                                                                                                       |
| Main runs         | A run counts as main's when it has no PR (from when it ended), or when its PR merged into the default branch while its verdict was `passed` (`mergedAt`, set by the signed merge webhook). Runs from before AI-882 have no PR and count: the executor only ever ran main's commit.                    |
| Baseline          | Every finished run, main or PR, compares with the newest finished main run on the same routes (`routeKey`), newest by when it became main's. None: `no_baseline`. Only the latest 20 runs (`TASK_EVAL_LIMITS.listed`) are read, as before; a PR run older than that is not marked when its PR merges. |
| Thresholds, money | Unchanged from ADR-0282.                                                                                                                                                                                                                                                                              |

### Consequences

- Good: a PR run is scored against main, never against another unmerged PR.
- Good: a merged PR's passing run becomes main's baseline without a new main run.
- Bad: until PR runs can be started, `pullRequest` and `mergedAt` stay null in production.
- Risk: none new. The merge hook reads only a signed webhook's repo and PR number and writes one field on a stored run.
