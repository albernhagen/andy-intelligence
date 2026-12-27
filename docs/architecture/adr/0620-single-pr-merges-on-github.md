---
title: Andy merges a single PR on GitHub; the web app links there instead of merging it
status: proposed (AI-1284; Andy asked for it on Dec 27; accepted when he merges its PR)
date: 2026-12-27
amends: 0157 (no single-PR Merge button in the web app), 0388 (who merges a kept PR)
---

# 0620 — Andy merges a single PR on GitHub

AI-1284. Andy (Dec 27): when an inbox item wants him to merge a PR, it should link to GitHub instead of merging through the UI.

## Decision

- **Web app:** the inbox's To merge item and the ticket panel (Ready for review) show **Review and merge PR #N on GitHub**, a link to the PR, in place of the Merge button (ADR-0157). The link renders only for a github.com pull request URL.
- **Who merges a kept PR (amends ADR-0388):** still only Andy, now on GitHub as himself, or with the inbox's Merge all (ADR-0433), which keeps the owner approval, diff pin and queue. MCP `merge_pr` still refuses a kept PR for every caller.
- **Unchanged:** the route `POST /api/projects/{id}/merges` (paired with `merge_pr` in `parity.ts`), Merge all and Do all, the merge queue and the gate.

## Consequences

- A single merge on GitHub skips what the queue added: the approval pinned to the diff Andy saw, the queue's order and its update from main. GitHub's own rules are the guard there: required checks must pass and conflicts block the button. A push after Andy opened the page shows on the PR itself before he merges.
- Two PRs that pass alone but break together are still caught by `main`'s checks and the red-main fix (ADR-0225), as for any merge.
- The web app no longer calls the single-PR route. Removing it, or moving Merge all to GitHub links too, is open for Andy to ask.
