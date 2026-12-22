---
title: "No main eval run to compare with is neutral, and the first merged measurement seeds main's baseline"
status: proposed (accepted when Andy merges AI-1142's PR)
date: 2026-12-22
amends: 0470 (no main baseline no longer fails), 0327 (when a PR run counts as main's)
---

# 0476 — No main eval run to compare with is neutral, and the first merged measurement seeds main's baseline

AI-1142. Once `main` required `task-evals` (ADR-0470), every PR that changed agent tool or procedure files was blocked. No run had ever had a main baseline: every PR run from #974 to #1039 ended "no main run to compare with". Nothing creates the first baseline on its own. A main run starts only when Andy presses Start or the weekly model refresh moves an alias, and Settings refuses a start while any run is in flight. A PR run counted as main's only if it passed against a baseline and merged, which can't happen with no baseline.

## Decision Outcome

| What      | Decision                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check     | A finished run with no main baseline posts **neutral** (passes the required check) on every PR, a person's or an agent's, once at least one case passed. A run that read the PR's changes and passed no case fails ("No case passed"): with nothing to compare against, that is the only floor. Its text says the score wasn't compared and how a baseline comes about. ADR-0470's "no main baseline still fails" is withdrawn. |
| Seeding   | A PR run that read the PR's changes (`testsChange`), ran the merged head commit and ended with no baseline counts as main's from the merge, like a passed one (ADR-0327), when at least one case passed. That is the first measurement of the harness that merged.                                                                                                                                                              |
| Unchanged | A score drop against an existing baseline still fails. Skips stay as ADR-0470 has them. A run that read none of the PR's changes, a branch run and an unmerged PR run never become main's. Andy can still start a main run from Settings.                                                                                                                                                                                       |

### Consequences

- Good: a required check can't deadlock on a run nothing starts. The first harness PR to merge on a new route sets the baseline, so every later one is compared.
- Bad: the first harness change on a route merges with its score measured but not compared, and that score becomes the bar. A poor first run (at least one case passed) sets a low bar until a main run or a better merged run replaces it.
- Risk: R-AI-1142.
