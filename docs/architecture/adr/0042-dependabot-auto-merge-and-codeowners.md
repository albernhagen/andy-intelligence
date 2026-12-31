---
title: Dependabot auto-merges npm patches, stable minors; CODEOWNERS asks Andy
status: accepted; amended by 0735 (no workflow turns on auto-merge; the merge queue merges npm updates by the merge mode), 0124 (CODEOWNERS lists only the kept paths, no `*` line: AI-217), 0116 (proposed: the control plane classifies and merges Dependabot PRs with the App token, Actions pin bumps included, and bot merges deploy)
date: 2026-11-03
amends: 0031
---

# 0042 — Dependabot auto-merge for npm patches and stable minors; CODEOWNERS requests Andy's review

Decided by Andy, 2026-11-03.

## Context and Problem Statement

Dependabot opens grouped weekly PRs (ADR-0025, ADR-0030). Andy merges each by hand, and he got no notification when they opened. The baseline set `allow_auto_merge: false` (ADR-0031).

Facts (GitHub and fetch-metadata docs, 2026-11-03):

| Topic                    | Fact                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Update type              | `dependabot/fetch-metadata` (v3.1.0) gives `updated-dependencies-json`: each dependency's `updateType` and `prevVersion` (a grouped PR lists all of them).                            |
| Token                    | A `pull_request` workflow on a Dependabot PR gets the write scopes its `permissions:` asks for; it gets only Dependabot secrets, so the review agents skip Dependabot PRs (ADR-0030). |
| Merges by `GITHUB_TOKEN` | Events caused by `GITHUB_TOKEN` generally start no new workflow runs; GitHub's docs don't name auto-merge, so `deploy.yml` also skips bot actors instead of relying on it.            |
| Review requests          | Dependabot's `reviewers` option was replaced by CODEOWNERS. A code owner is requested on every PR that touches owned files, except the PR's own author.                               |

## Decision Outcome

| Question           | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What auto-merges   | npm PRs where **every** dependency is a patch, or a minor of a package at 1.0 or later. Manual: majors; 0.x minors (breaking by convention); GitHub Actions (they run with tokens, OIDC and secrets, and pin the review and deploy workflows themselves; one grouped PR a week); Terraform providers (Andy plans and applies those); unreadable metadata. Logic in `scripts/dependabot-merge.mjs`, tested including its `$GITHUB_OUTPUT` entry point. |
| How                | `dependabot-auto-merge.yml` → composite action `platform/actions/dependabot-auto-merge` → `gh pr merge --auto --squash`. GitHub merges only after every required check passes (CI, CodeQL, dependency review, secret scan, Terraform checks; the review agents report "not reviewed" on Dependabot PRs).                                                                                                                                              |
| Who can trigger it | Only Dependabot's own events on a same-repo Dependabot PR (`user.login` and `actor` both `dependabot[bot]`). A human push to a Dependabot branch skips the job.                                                                                                                                                                                                                                                                                       |
| Write token safety | The job checks out the **base** commit, so the action and script that hold the write token come from `main`, never from the PR (Dependabot PRs bump pins inside `platform/actions/`). Never `pull_request_target`.                                                                                                                                                                                                                                    |
| Deploys            | `deploy.yml` skips pushes whose actor is `github-actions[bot]` or `dependabot[bot]`, so auto-merged updates reach the control plane only with Andy's next merge (or a manual run). Push-triggered scans on `main` may also skip these commits; the PR ran them.                                                                                                                                                                                       |
| Repo setting       | `allow_auto_merge: true` in `platform/baseline/github/repo.json`. Applied by Andy with `baseline.mjs`.                                                                                                                                                                                                                                                                                                                                                |
| Notifications      | `.github/CODEOWNERS` with `* @albernhagen` (seed file in the baseline): Andy is requested on every PR he didn't author, Dependabot's included. The ruleset keeps `require_code_owner_review: false` (Andy can't approve his own PRs). Paths listed after `*` are the review gate's protected paths (§4.5).                                                                                                                                            |

### Consequences

- Good: routine updates land without Andy; majors still get a look; Andy is notified of every Dependabot PR; managed repos get both through the baseline.
- Bad: a compromised npm patch/minor release that outlasts the 7-day cooldown and passes every scan merges unreviewed (threat model R17); it reaches prod only with Andy's next merge, which he may not inspect for it. GitHub Actions bumps still need Andy.
