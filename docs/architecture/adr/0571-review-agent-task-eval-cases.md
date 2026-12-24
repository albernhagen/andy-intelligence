---
title: Review-agent procedures are scored by task eval review cases, and a PR run takes the cases its change reads
status: proposed (accepted when Andy merges AI-1136's PR)
date: 2026-12-24
amends: 0245 (steps a case replays; 5 cases a run), 0470 (agent-evals retired with no review score), 0482 (which files a PR run reads)
---

# 0571 — Review-agent procedures are scored by task eval review cases, and a PR run takes the cases its change reads

AI-1136. ADR-0470 retired the `agent-evals` workflow check, which ran review cases against a PR's review procedures. The `task-evals` check replays only build, refine and fix, so a PR that weakens `adversarial-review.md` or `security-review.md` got no live score.

## Decision Outcome

| What      | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Step      | A case may replay `review`: a past PR's diff (in the case file) through the adversarial or security review procedure. It runs as a read-only `review` eval task on its project, on the model the live review workflows pin (sonnet, on the subscription and Claude Code; a test holds them equal; a comparison's review route wins), at the case's commit on the default branch, with no branch, checks, hidden tests or judge. It runs with builds off too. |
| Executor  | The context's `eval.reviewAgent` (`adversarial-review` or `security-review`, only on a review eval) names the procedure and result schema the task reads, from the run's procedure commit (a PR run: its head). The diff is in the prompt as data in a block it can't close, standing in for `.review/pr.diff`.                                                                                                                                              |
| Grading   | The control plane grades the findings when the task reports, with the old review evals' vocabulary: `finding` (a finding at one of the severities, in a file ending a name, mentioning one of some words), `no-finding`, `max-findings`. A case passes only when every expectation holds. The verdict counts review cases like any other.                                                                                                                    |
| Cases     | Four, ported from the old review evals: a planted finding and a clean diff per agent. A clean-diff case catches a review weakened toward false blockers.                                                                                                                                                                                                                                                                                                     |
| PR runs   | A PR run reads `platform/procedures/{build,refine,fix,adversarial-review,security-review}.{md,schema.json}` from its head, and takes only the cases that read the procedures it changed (a review case reads its agent's). With none, or a file list cut short, it takes every case. Its baseline is main's newest run that ran each of its cases on the same route, compared on those cases alone.                                                          |
| Cap       | A run takes at most 9 cases, every case: main and weekly runs score them all. Review tasks are short and read-only (40 turns, 45 minutes).                                                                                                                                                                                                                                                                                                                   |
| Not built | Other `*review*` procedures (pre-push, design, product) start no review run and have no cases; the live review workflows are unchanged; past review tasks can't be added as cases (they record no diff or expectations).                                                                                                                                                                                                                                     |

### Consequences

- Good: one eval path and one verdict for every agent procedure; a weakened review procedure scores lower on its PR.
- Good: a PR changing one procedure spends quota only on that procedure's cases.
- Bad: a main or weekly run is up to 9 tasks at once instead of 5; the agent-task dial and global cap still bound it.
- Bad: the review sees the case's commit, not the PR merged into it: the diff carries the change, and new files are in it in full.
- Bad: the review model is pinned in two places (the workflows and `REVIEW_EVAL_ROUTE`); a test fails when they differ.
