---
title: The control plane posts the task eval verdict as a `task-evals` check on platform PRs
status: proposed (accepted when Andy merges AI-885's PR)
date: 2026-12-22
amends: 0401 (what a harness PR's run reports)
---

# 0427 — The control plane posts the task eval verdict as a `task-evals` check on platform PRs

AI-885. A harness PR's eval run (ADR-0401) records a verdict, but GitHub can't see it, so a score drop can't block a merge.

## Decision Outcome

| What        | Decision                                                                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check       | A check run named `task-evals` on the PR's head commit, posted by the control-plane GitHub App (`CodeHost.postCheck`).                                                                                                    |
| States      | In progress when the PR's run starts. Success when its verdict passed. Failure when the score dropped, when cases were skipped at the quota reserve, or when there is no main run to compare with.                        |
| Not harness | A ready platform PR that changes no harness path gets a successful check ("not an agent tool change"), so the check can be required on every PR.                                                                          |
| Text        | Pass rate, cost per passed case, the run it was compared with, and a link to the runs page (the control plane's https origin only). Built from the run's stored numbers and fixed sentences: no PR, ticket or agent text. |
| Updates     | Each state posts a new check run; GitHub shows the newest of a name, so no check run id is stored.                                                                                                                        |
| Failures    | A post that fails (no grant, host down) is logged as a warning; the eval run goes on.                                                                                                                                     |
| Grant       | The App's Checks permission goes from read to write (`APP_PERMISSIONS`); Andy grants it by hand on the existing App (runbook `github-app.md` §13). Requiring the check on `main` is Andy's choice, after the grant.       |

### Consequences

- Good: a harness change whose score drops can't merge once `task-evals` is required.
- Bad: a PR waiting on another run has no check until its own run starts; one dropped at the quota reserve keeps none until its next push. A required check then stays pending, which blocks the merge, the safe side.
- Bad: no main run on the same models and effort levels fails the check; the fix is a main run from Settings.
- Risk: Checks write lets the App post any check on any installed repo. See [R-AI-885](../../security/risks/R-AI-885.md).
