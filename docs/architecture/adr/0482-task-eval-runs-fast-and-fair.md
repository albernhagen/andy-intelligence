---
title: Task eval cases run at once, a PR starts a run only when the run reads its change, and graders decide a case
status: proposed (accepted when Andy merges AI-1154's PR)
date: 2026-12-22
amends: 0245 (cases one at a time), 0282 (a blocker fails a case; the project's checks grade), 0401 (which PR changes start a run)
---

# 0482 — Task eval cases run at once, a PR starts a run only when the run reads its change, and graders decide a case

AI-1154. Task eval runs on Dec 22 took 47 to 69 minutes and passed at most 1 of 5 cases. Measured causes: cases ran one at a time (10 to 18 minutes each); most PR runs read none of the PR's change (only the replayed steps' procedures and schemas come from the head) yet ran in full; agents reported sandbox problems at the cases' Dec 8 to 10 commits (`scripts/` git tests under `safe.bareRepository = explicit`, Prettier unable to read CODEOWNERS), and any blocker failed the case even when the judge found the criteria met; the graders' full project checks hit the same sandbox problems; one case's hidden tests called functions only its merged fix added.

## Decision Outcome

| What        | Decision                                                                                                                                                                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| At once     | A run starts every case at once. A case the project's agent-task dial or the global cap holds stays waiting and starts when another case ends; with no case running it fails, as before. At the 80% reserve the cases not started are skipped and the run stops once the running ones end. |
| Trigger     | A platform PR starts a run only when it changes a file the run reads from its head: `platform/procedures/{build,refine,fix}.md` or `.schema.json` (or its file list is cut short). Others get a passed `task-evals` check, "No eval run needed".                                           |
| Grading     | The graders decide: a task that finished without failure or cap passes when its graders pass. A reported blocker is kept on the result and named in a failed case's reason.                                                                                                                |
| Case checks | A build or fix case may name `checks` (the same command rules as a project's, ≤ 8), which replace the project's for the agent's prompt and the graders. The four build and fix cases name a scoped set that passes at each known-good commit in about 1.5 minutes.                         |
| Cases       | `build-ai-787` drops its hidden tests (they import functions only its fix added); `refine-ai-773` keeps only the criterion its ticket body supports.                                                                                                                                       |

### Consequences

- Good: a run takes about as long as its slowest case, not the sum; PRs that change cases, the executor or its scripts no longer start runs that measure main.
- Good: a case fails for the work, not for the sandbox's view of an old commit.
- Bad: a run takes up to 5 agent-task slots at once, which builds then wait for; the dial and global cap still bound it.
- Bad: executor and case changes are no longer measured by a PR run; they never were (the run used main's copies), and a main run after the merge measures them.
- Bad: scoped checks don't run the whole suite at a case's commit; the hidden tests and judge carry the grade.
