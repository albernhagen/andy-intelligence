---
title: Baseline update PRs that change no owner-review path merge on their own under Merge when green
status: proposed (Andy asked for it on 2026-12-20, AI-978; accepted when he merges its PR)
date: 2026-12-21
amends: 0202 (an update PR no longer always waits for Andy), 0223 (a ticketless PR the queue takes)
---

# 0372 — Baseline update PRs that change no owner-review path merge on their own

AI-978. Every platform files update PR (`baseline/update-*`) waited for Andy, and its body said "Andy merges it, because it changes workflows". Many change no workflow: albernhagen/medi#164 changed only `.andy/baseline.json` and `docs/plain-writing.md`, was green, and still waited.

## Decision Outcome

| What               | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which PRs          | An update branch (`baseline/update-<sha7>`, optional `-<config8>`), listed by GitHub as opened by the App, not from a fork, and every commit on it by that same login with a signature GitHub verified (`isAppBaselineUpdate`, `packages/domain/src/baseline-auto-merge.ts`). A listing cut short or any other commit: not one, so it waits as before.                                                                                        |
| Owner-review paths | Any changed path (renames under both names) the gate protects (`protectedFiles`: `.github/**`, `lefthook.yml`, `AGENTS.md`, `package.json` and the rest; the longer list unless the project is on Autopilot), a kept path (`KEPT_PATHS`), or a pattern in the repo's CODEOWNERS on its default branch. Any one adds `kept_path` to the merge verdict, so Andy merges it, as before.                                                           |
| How it merges      | `merge_pr`'s automatic offer (ADR-0223), on the same webhooks, cap and merge queue as a session PR: such a PR counts as ready for review without a ticket, and its mode is the project's. Only under Merge when green (`all-clean`); every other mode leaves it to Andy. The queue re-checks the mode at merge time and merges pinned to the judged head with the App's identity. Andy's Merge button can merge it too, as any PR (ADR-0157). |
| PR body            | Says which: merges on its own (no owner-review path, mode Merge when green), Andy merges because of the mode, or Andy merges because of named paths (first five, then a count). Unreadable CODEOWNERS says Andy merges.                                                                                                                                                                                                                       |
| After the merge    | Unchanged: the webhook's settings follow-up and new-repo setup key on the merged branch and merge commit, not on who merged; the PR itself writes `.andy/baseline.json`.                                                                                                                                                                                                                                                                      |

### Consequences

- Good: an update that touches only docs, the record or other non-owner files lands with no click.
- Bad: five extra GitHub reads each time an update PR is judged (the open PR list page, its commits, CODEOWNERS at three paths); four when one opens (the repo, CODEOWNERS at three paths).
- Risk: [R-AI-978](../../security/risks/R-AI-978.md).
