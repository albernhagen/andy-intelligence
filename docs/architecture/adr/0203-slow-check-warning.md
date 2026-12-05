---
title: "Slow-check warning: a workflow_run job names PR jobs that ran past a time budget"
status: superseded by ADR-0210
date: 2026-12-04
---

# 0203 — Slow-check warning

AI-513. Andy, 2026-12-03: every PR check should take a few minutes; 10+ minutes is unacceptable. Andy, 2026-12-04: every improvement here applies to all managed projects. A slow job should be visible on the PR that has it, in every repo, without anyone timing checks by hand.

## Decision

- **`check-time.yml`** (managed file, ADR-0038) runs on `workflow_run` `completed` for the PR workflows of this repo and the baseline (by name; a name a repo lacks is ignored). `platform/actions/check-time` → `scripts/check-time.mjs` reads the finished run's jobs and, for any that ran past the budget, adds a check run `slow check: <workflow>` on the run's commit with conclusion `neutral`, listing each slow job and its minutes. All on time: nothing is written.
- **Never a gate.** `neutral` can't block a merge, and the check is in no ruleset.
- **Budget.** Repo variable `CHECK_TIME_BUDGET_MINUTES`, a whole number 1 to 120; else 5.
- **New entry point with a write token.** The job's own `GITHUB_TOKEN`, `checks: write` and `actions: read` only. `workflow_run` runs the default branch's workflow file; the job checks out the default branch (managed repos: the action pinned by SHA). The PR's code never runs; job names are data, made plain text before they reach Markdown. Runs from forks get no job. Cap: 5-minute timeout, one run per finished workflow run (ADR-0028).

## Consequences

- A slow check shows on its PR in every managed repo with the next baseline update, and on `main` commits.
- One more Actions job per finished workflow run (seconds each).
- Risk: [R-AI-513](../../security/risks/R-AI-513.md).
