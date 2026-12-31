---
title: A separate workflow links a PR's e2e screenshots in one comment
status: proposed (AI-1421; accepted when its PR merges)
date: 2026-12-30
---

# 0699 — A separate workflow links a PR's e2e screenshots in one comment

AI-1421. A managed project's `e2e` check runs its Playwright suite on every PR. The screenshots the suite saved stayed on the runner, so nobody reviewing the PR could see them.

## Decision

- **The `e2e` action uploads them.** On a PR, images in any `e2e-screenshots/` folder (by convention beside the Playwright config, emptied before the run), and Playwright's own in `test-results/`, go into one Actions artifact, `e2e-screenshots` (with the shard number when sharded), kept 14 days. It replaces the failure-only `e2e-<shard>` artifact: a failed run's results and report go into the same one.
- **A second workflow posts the link.** `e2e-screenshots.yml` runs on `workflow_run` when a PR's E2E run ends and posts one comment, or edits the one it posted before. The `e2e` job runs the PR's code, so it keeps `contents: read` and never gets a write token.
- **The comment job holds `pull-requests: write` and `actions: read` only.** It checks out nothing. The artifact is the PR's own data: its zip is listed, never extracted, and file names are cut to plain characters inside code spans, at most 50.
- **A link, not the images.** GitHub can't show an artifact's images in a comment.

## Not chosen

- **A pull request artifact with the images inline**, as the screenshot report does (ADR-0398): needs `contents: write` in every managed repo and a preview feature only some viewers have.
- **A second job in `e2e.yml`:** one more check on every PR (AI-554 made it one job), and its definition would come from the PR.

## Consequences

- A new write permission in every managed repo: [R-AI-1421](../../security/risks/R-AI-1421.md).
- Each PR's E2E run adds one check run to the default branch's newest commit, as every `workflow_run` workflow does.
- Reviewers download a zip to see the images.
