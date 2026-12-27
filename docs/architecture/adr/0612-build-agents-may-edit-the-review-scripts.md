---
title: Build agents may edit the review scripts
status: proposed (AI-1115; accepted when Andy merges its PR)
date: 2026-12-27
amends: 0063 (the profile no longer denies `scripts/review-*.mjs`), 0413
---

# 0612 — Build agents may edit the review scripts

AI-1115, after the secrets check (ADR-0596, ADR-0608, ADR-0611). The executor profile denied `scripts/review-*.mjs` because a review job ran them while holding the Claude token. Now a PR that changes one gets no token: the secrets check refuses the `review` environment to its runs, and the review check passes as "Andy reviews this PR himself".

## Decision

- **The profile drops `Edit(//**/scripts/review-*.mjs)`**, and `BUILD_DENIED_GLOBS` drops it too (a test keeps them equal). The publish check reads the profile's denies, so it stops refusing them.
- **They stay kept paths** (CODEOWNERS, ADR-0124): a build publishes them on a PR only Andy merges (ADR-0413).
- **Workflows (`.github/`) stay denied.** A PR's workflow can still reach credentials the secrets check doesn't guard: the Terraform plan identity (any branch of this repo), the preview deployer (any pull request) and repo-level secrets other than the Claude token. Releasing them waits on moving those behind the secrets check.

## Consequences

- A ticket that changes only review scripts and other files a build may edit now auto-builds; its PR waits for Andy's merge.
- In this repo a review job runs the PR's own review scripts, which is why the secrets check matters: a PR that changes one runs in owner mode, which skips Prepare and Finish, so no review script runs, even while the repo-level token is still there.
- Managed repos run the review scripts from the pinned andy-intelligence commit, never from their own PRs.
