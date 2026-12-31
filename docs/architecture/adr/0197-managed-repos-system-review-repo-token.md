---
title: Managed repos run the platform's system security review; its publish job gets a repo token
status: accepted, amended by 0384, 0735 (CI records the merge mode's risk)
date: 2026-12-03
amends: 0043
---

# 0197 — Managed repos' system security review and its repo token

AI-491: Carry the system security review to managed projects. Amends ADR-0043 (who may get a repo token from `POST /github/token`).

## Context and Problem Statement

The weekly whole-repo security review (ADR-0025, AI-493 coverage proof) ran only in this repo. Its `publish` job opens the threat-model PR with a 1-hour App token from the control plane, so the PR's checks run; `TOKEN_POLICY` names this repo's workflow only. A managed repo needs the same review and the same way to open its PR, without letting a repo's own workflow steps mint App tokens at will.

## Considered Options

1. **Reusable workflow in this repo, called `@main` by a baseline caller; token rule requires the platform's reusable workflow as the job's `job_workflow_ref`** (as the executor rule, ADR-0096).
2. **Composite action plus a managed copy of the whole workflow**; token rule trusts the repo's own `system-security-review.yml` on `main`. The token would go to steps the repo can rewrite.
3. **Publish with the job's `GITHUB_TOKEN`**. No control-plane change, but GitHub runs no checks on PRs that token opens, so the review PR could never pass its required checks.

## Decision Outcome

Option 1.

| Topic    | Decision                                                                                                                                                                                                                                                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workflow | `.github/workflows/system-security-review-run.yml` (reusable): `changes` → `review` (agent, no write credential, no OIDC) → `publish`. Scripts and the procedure come from the platform at the run's own commit (`job_workflow_sha`), moved out of the workspace, never from the calling repo.                                                                                           |
| Callers  | This repo's `system-security-review.yml` (adds the control-plane drift plan, `--profile platform`). Managed: baseline file from `template/.github/workflows/system-security-review.yml`, `@main` like `agent-run.yml`, no drift (the PR says so), `--profile managed` (any repo layout).                                                                                                 |
| Token    | `systemReviewEntry`: `workflow_ref` = `<repo>/.github/workflows/system-security-review.yml@refs/heads/main`, `job_workflow_ref` = `albernhagen/andy-intelligence/.github/workflows/system-security-review-run.yml@refs/heads/main`, run started by `schedule` or `workflow_dispatch`, repo registered to an enabled project. Same token: 1 h, that repo, contents + pull requests write. |
| Caps     | One run at a time per repo; scheduled weekly only when something merged in 7 days; 60 minutes, 400 turns, on the repo's subscription token. A manual run is Andy's action (ADR-0191). Token issue stays ≤ 30/minute per instance.                                                                                                                                                        |
| Trigger  | The repo's schedule and `workflow_dispatch`. AI-483 (milestone-end review) dispatches it; it adds no trigger of its own here.                                                                                                                                                                                                                                                            |

### Consequences

- Good: every managed repo's threat model is reviewed as a whole, with the same coverage proof; one workflow to maintain; the token goes only to the platform's own steps.
- Bad: a change to the run workflow on `main` reaches every managed repo at once (as the executor). A managed repo's write-access holder can dispatch it repeatedly, spending that repo's token's quota and getting App-opened PRs on that repo only (R-AI-491).
