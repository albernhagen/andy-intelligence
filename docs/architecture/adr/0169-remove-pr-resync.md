---
title: Remove the Re-sync open PRs workflow and the PR sync setting; GitHub's own update-branch covers it
status: accepted
date: 2026-12-01
supersedes: 0111, 0139
amends: 0157 (drops the PR sync setting; the web Merge button stays), 0043 (TOKEN_POLICY loses `resync-prs.yml`)
---

# 0169 — Remove PR re-sync; GitHub's update-branch covers it

AI-418: Remove PR re-sync feature. Andy, 2026-12-01: "Let's do remove resync open PRs (we can do that with github)".

## Context and Problem Statement

The Re-sync open PRs workflow (ADR-0111) merged `main` into every open PR after each merge, with an App repo token. ADR-0157 turned it off by default (PR sync `queue`) once the merge queue synced the PR that is next. What was left was a workflow, a composite action, a script, a public route (`POST /github/pr-sync`), a token policy entry and a project setting, all for an option nobody uses. GitHub already offers the same thing per PR: the **Update branch** button, and the "Always suggest updating pull request branches" repo setting.

## Decision Outcome

| Topic             | Decision                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Removed           | `.github/workflows/resync-prs.yml`, `platform/actions/resync-prs`, `scripts/resync-prs.mjs`, `POST /github/pr-sync`, the `resync-prs.yml` entry in `TOKEN_POLICY`, the `no-auto-sync` baseline label.         |
| Setting           | `Project.prSync` and MCP `set_pr_sync` are gone, with the Settings → Automation picker. Stored projects keep the field; it is ignored on read. An old logged `prSync` change can no longer be reverted.       |
| Keeping PRs fresh | The merge queue syncs the PR that is next (ADR-0150, unchanged). For any other PR: GitHub's Update branch button. Agent PRs keep sync tasks (ADR-0083).                                                       |
| Kept              | The review verdict carry-forward (ADR-0140): the merge queue's update-branch pushes as the App, so `resync-bot` (now "the App that merges the base branch in") stays. `scripts/coordinator/resync.mjs` stays. |

### Consequences

- Good: one entry point, one token grant and one setting fewer; less code to keep.
- Bad: a PR not yet next in the queue stays behind `main` until someone clicks Update branch or it reaches the queue head. Same as the `queue` default since ADR-0157.
- Repos that set `RESYNC_PRS` or created the `no-auto-sync` label keep them until removed by hand; nothing reads them.
