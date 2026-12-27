---
title: The Claude token lives only in the gated environments; the sync deletes the repo secret
status: proposed (AI-1274; accepted when Andy merges its PR)
date: 2026-12-26
amends: 0212 (the sync no longer keeps a repo-level copy once the environments hold the token)
---

# 0611 — The Claude token lives only in the gated environments

AI-1274, the last of three steps after ADR-0608. The token is in the `agent` and `review` environments (AI-1268), and both list the App's secrets check as their protection rule (AI-1273). While the repo secret is still there, any workflow on any branch can read it, so the secrets check protects nothing yet.

## Decision

- **The token sync deletes `CLAUDE_CODE_OAUTH_TOKEN` at repo level** once all of these hold, checked at most daily per repo (`repoSecretRemoval`, `packages/domain/src/agent-token-sync.ts`):
  - the current version was written everywhere, and the repo secret is there;
  - `agent` and `review` both exist and hold the token;
  - both list the control plane's own App as a protection rule;
  - no workflow on the default branch reads the token in a job that names no environment (`jobsReadingTheTokenBare`; at most 40 files read, more keeps the secret). A line reader: a token mention outside every job it found (other indentation, tabs, a workflow-level `env:`) counts as unread.
    Any fact it can't read keeps the secret.
- **After removal the sync writes it back only when no token environment is left.** The ledger records `repoRemoved`, a missing repo secret then reads as in sync, and new token versions go to the environments only. If both environments are later deleted, the sync writes the repo secret again (`restore_repo`) and removal starts over.
- **The setup page counts the review environment's copy** as the review agents' token.
- **This repo is done by hand** (the sync skips it, ADR-0212): runbook `agent-environment.md` step 6.
- **On a PR that changes a guarded file, the review check fails when a PR workflow job reads the token but names no environment** (`platform/actions/review-owner-check/bare-jobs.mjs`, the review check's copy of the domain reader; a test keeps the two equal). The "repo token visible" self-test stays a warning: it can't tell a repo waiting on removal from a broken one, so as an error it would turn guarded PRs red during rollout.
- **A job that calls a reusable workflow (`uses:`) is exempt.** It can't name an environment; the called workflow's jobs are read like any other, and a callee job that names an environment gets that environment's secret, not the one passed in.

## Consequences

- Undo: delete the repo's ledger record, or re-add the secret by hand. The sync writes environments only while `repoRemoved` is set.
- A managed repo with a workflow that still reads the token bare keeps its repo secret until that workflow names an environment.
