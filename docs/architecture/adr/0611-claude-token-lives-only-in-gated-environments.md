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
  - no workflow on the default branch reads the token in a job that names no environment (`jobsReadingTheTokenBare`; at most 40 files read, more keeps the secret).
    Any fact it can't read keeps the secret.
- **After removal the sync never writes it back.** The ledger records `repoRemoved`, a missing repo secret then reads as in sync, and new token versions go to the environments only.
- **The setup page counts the review environment's copy** as the review agents' token.
- **This repo is done by hand** (the sync skips it, ADR-0212): runbook `agent-environment.md` step 6.
- **The owner-review step stays a warning.** It can't tell a repo that's waiting on removal from one that's broken, so making it an error would turn guarded PRs red during rollout.

## Consequences

- Undo: delete the repo's ledger record, or re-add the secret by hand. The sync writes environments only while `repoRemoved` is set.
- A managed repo with a workflow that still reads the token bare keeps its repo secret until that workflow names an environment.
