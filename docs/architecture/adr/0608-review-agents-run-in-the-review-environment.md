---
title: Review agents run in the review environment; PRs that change review files get Andy's review
status: proposed (AI-1114; accepted when Andy merges its PR); amended by 0731 (nested `.github/` folders are guarded too); amended by 0745 (on Autopilot a workflow edit that adds no access merges once both reviews started from main passed)
date: 2026-12-26
amends: 0596 (protected paths become a fixed list of the files a gated job runs)
---

# 0608 — Review agents run in the review environment; PRs that change review files get Andy's review

AI-1114, second of three tickets after ADR-0596. The secrets check refuses the token to a run whose PR changes a protected path. ADR-0596 took those paths from CODEOWNERS, which also lists files no gated job runs (`AGENTS.md`, `gate.ts`, `infra/**`). Andy picked, on Dec 26, that PRs which change workflows or review scripts get no agent review and he reviews them himself; every other PR keeps its reviews.

## Decision

- **A fixed list replaces CODEOWNERS.** `SECRETS_CHECK_PATHS` (`packages/domain/src/run-gate.ts`): `.github/**`, `**/CODEOWNERS`, `.claude/settings*.json`, `.mcp.json`, `platform/actions/**`, `scripts/review-*`, `scripts/git-env.mjs`. These are the files a review job runs or that steer the agent it starts. A PR changing only other owner-merge files keeps its agent reviews. Over the 59 PRs merged before Dec 26, 11 would have skipped the agents (18 with the CODEOWNERS list).
- **Every listed path is a kept path** (`merge-paths.ts`, CODEOWNERS), so a PR without an agent review always waits for Andy's merge.
- **The review jobs name `review`.** A scope job with no environment and no secrets runs `platform/actions/review-owner-check` (same list, `paths.json`) on the PR's diff. On a PR that changes none of the files, the review job names `environment: review` and runs as before. On one that does, it names no environment, runs no agent, and passes as "Andy reviews this PR himself". The check keeps its name, so required checks, re-runs and the merge verdict are unchanged.
- **Self-test.** On those PRs the job warns when it can still read `CLAUDE_CODE_OAUTH_TOKEN` with no environment, which is true until AI-1268 moves the token out of the repo secrets.
- **Tests keep the lists honest.** `scope.test.mjs` fails when `paths.json` differs from `SECRETS_CHECK_PATHS`, when a listed path isn't kept, or when a review workflow runs a local file (actions, scripts and their imports) the list misses.

## Consequences

- Until AI-1268, an edited workflow can still read the repo secret; the warning says so on every such PR.
- A failed scope job leaves the review job on `review`, so the agent still runs and the secrets check still decides.
- Managed repos get the new workflows with their next platform update; their `review` environment holds no rule until AI-1268 sets it up.
