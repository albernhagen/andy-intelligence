---
title: The weekly Improve task edits its fixes and the executor opens one PR per fix
status: proposed (accepted when Andy merges AI-1189's PR)
date: 2026-12-24
amends: 0520 (the Improve task ran read-only and opened nothing)
---

# 0535 — The weekly Improve task edits its fixes and the executor opens one PR per fix

AI-1189, part of epic AI-938. ADR-0520 started the weekly Improve task read-only: its fixes were stored as proposals and nothing opened a PR. Its follow-up was an executor change in protected files, made here.

## Decision Outcome

| What           | Decision                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent          | `improve` becomes an editing step: the build's tools, sandbox and profile rules (`STEP_ALIASES`, `WRITE_STEPS`), and like a build it may change kept paths the profile doesn't deny (`KEPT_PATH_STEPS`). Its agent step gets 40 minutes, as a fix run; the task's deadline is 70 minutes. It still runs no project checks of its own (`EDITING_STEPS` is unchanged): the PR's CI does.                      |
| Split          | The agent makes all its fixes in one checkout and lists each fix's paths. The publish job (`scripts/executor-publish-improve.mjs`) splits the change by those paths: every changed file must belong to exactly one fix this run can publish, or nothing is pushed. A listed folder covers the files under it. A fix that changed nothing opens no PR.                                                       |
| Branches, PRs  | One commit per fix from the agent's base commit, with only that fix's files, on `improve/<runId>/<fix>` (`<fix>` is the fix's place in the result, 1 to 3), and one PR per fix into the default branch. One repo token per run, as for a build. A fix whose push or PR fails is warned about; the others still open.                                                                                        |
| Which repo     | Only the run's own repo. A `project` fix always publishes; a `platform` fix publishes only in the platform's own repo (its project is AI). A managed project's platform fix stays a proposal with no PR. Files it changed refuse the publish, so the agent leaves those unedited.                                                                                                                           |
| Record         | The report carries `improvePullRequests` (`[{fix, number}]`); the control plane stores each on that week's fix by its place in the result, only when the fix's repo is the project's, so a fix dropped as already covered (AI-948) never shifts the others.                                                                                                                                                 |
| Who merges     | Improve PRs have no ticket: the unowned PR sweep gives each an owner ticket (ADR-0485). The gate leaves every `improve/` branch to Andy (`bot_merge_class`), whatever its commits; kept paths and tooling files are listed on the PR as for a build.                                                                                                                                                        |
| Change records | A per-fix branch writes one record per fix, `improve-<runId>-<fix>`. Its signal is the run's `expectedSignal` when set, else the fix's: a repeated review finding kind maps to that kind's share of PRs. A failure cause, a blocker or a weekly finding has no measured signal yet, so its merge writes no record and files nothing (logged). The one-PR form `improve/<runId>` keeps ADR-0507's behaviour. |
| Out of scope   | Platform fixes from managed projects (a later ticket can file them in project AI), signals for failure causes and blockers, and running the project's checks inside the task.                                                                                                                                                                                                                               |

## Consequences

- The Improve task now writes to repos from inputs other agents and reviews wrote. It is bounded by the build's sandbox and protected paths, the split rule, at most 3 PRs a week per project, and Andy's merge of every PR.
- `RunReportRequest` gains one optional field; reports without it are accepted.
- R-AI-1117 is re-opened for review as R-AI-1189.
