---
title: "One job per PR check, parallel inside it; slow-check warning on an hourly sweep"
status: proposed
date: 2026-12-05
---

# 0210 — One job per PR check

AI-554. Andy, 2026-12-05: too many checks on a PR; parallelize inside one check instead. A PR listed 34 check runs, `main`'s head 107 (75 from `check-time.yml`'s `workflow_run`, which puts its job on the default branch's newest commit for every finished workflow). Every check must still take a few minutes (Andy, Dec 3).

## Decision

- **Parallel inside the job, not across jobs.** `check` runs lint, typecheck, test and build side by side on the runner's 4 cores (`platform/actions/ci-check/check.sh`); `ui-screenshots`, managed `e2e` and `sandbox-self-test` are one job each. No matrix shards, no result jobs. Required check names don't change.
- **UI suite against a prebuilt app in CI.** `vite build` + `vite preview` with the same fake API; measured 1.2 min for 194 tests with 4 workers, against 3.4 min on the dev server.
- **Slow-check warning (supersedes ADR-0203's trigger).** `check-time.yml` runs hourly on a schedule and sweeps the watched workflows' runs finished in the last 75 minutes; a slow run gets its neutral `slow check: <workflow>` check run once per commit. Same token (`checks: write`, `actions: read`), default branch's code only, forks skipped; cap 300 runs per workflow a sweep, named in a warning when hit and a 5-minute timeout (ADR-0028). It adds one check run an hour to `main`, not one per workflow run.
- **Push-only jobs in their own workflow.** `context-budget-trim` moves to `context-budget-trim.yml`, so PRs don't list it as skipped.
- Free 4-core `ubuntu-latest` runners; no paid larger runner.

## Consequences

- A PR lists about 20 checks; a failing piece is found by its log group in the one job, not by its own check.
- A slow check shows on its PR up to an hour after it finished.
- Merging required checks into fewer names (actionlint and terraform into `check`, one CodeQL job, one scan job) needs a ruleset change; left to a follow-up.
- Risk: [R-AI-513](../../security/risks/R-AI-513.md).
