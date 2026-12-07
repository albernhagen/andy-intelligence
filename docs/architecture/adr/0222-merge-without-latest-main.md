---
title: A PR merges without the latest main; only a conflict syncs it
status: accepted (Andy, 2026-12-07: "Drop the up-to-date rule")
date: 2026-12-07
amends: 0124 (the clean rule no longer needs the latest default branch), 0144 (the queue no longer syncs before each merge), 0150 (the queue syncs only a conflicting head), 0083 (sync runs only for a conflict)
---

# 0222 — Merge without the latest main; sync only a conflict

AI-607. Andy, Dec 7: "Why does every merge to main require the others to update?" Each merge made every other open PR stale, and each one merged `main` and re-ran every check and both review agents before it could merge.

## Cause

Not GitHub: `protect-main` has never required up-to-date branches (ADR-0144). It was ours:

| Where                                         | What it did                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| `mergeVerdict` (ADR-0124 clean rule)          | `behind_default_branch` held any PR whose head lacked main's tip.                     |
| Merge queue (ADR-0150)                        | Synced each such head (sync task or update-branch), then waited for its checks again. |
| Sync runs (ADR-0083)                          | Every move of `main` started a Claude run for every open agent PR behind it.          |
| `ship-pr.md` step 10 and session instructions | Told worker sessions to merge `main` whenever it moved.                               |

## Considered options

| Option                                             | Result                                         | Cost                                                                                                                         |
| -------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| GitHub's native merge queue                        | Tests each PR on main plus the PRs ahead of it | Only for repos owned by an organization; private ones need Enterprise Cloud. Every repo here is owned by a personal account. |
| Build a test-the-merge queue (temp branch main+PR) | Same as native                                 | A large build                                                                                                                |
| **Drop the rule (chosen)**                         | A clean PR merges as is                        | Two PRs green alone but broken together land on `main`; its checks catch it after                                            |

## Decision

- **The verdict no longer asks for the latest `main`.** `behind_default_branch` and `up_to_date_unknown` are no longer given (kept in the schema so stored verdicts parse). `upToDate` is still read, only to let a fix through a red main (ADR-0219).
- **A conflict is the only reason to sync.** New fact `PullRequest.conflicts`, from GitHub's `mergeable_state` (`dirty` → true; `unknown` → null, not computed yet). New reason `conflicts_with_default_branch`; the queue syncs it exactly as it synced a behind head (one round per head, 3 per PR). GitHub computes it lazily, so a PR still `unknown` is re-read up to 3 times, 1 s apart. Still null: the verdict doesn't wait, and a merge GitHub then refuses is re-judged; a conflict found then goes to the sync, not a drop.
- **Sync runs start only for an agent PR GitHub reports as conflicting.** Still unknown after the re-reads: the old behind check decides, so no conflict is missed.
- **Combined breaks are caught by `main`'s own checks**: the red-main re-run (ADR-0220) and hold (ADR-0154), and a fix merges through it (ADR-0219). Unchanged.
- **Scope:** merges into a default branch only. Epic and night merges into an epic branch never used the up-to-date rule and are unchanged. Risk: [R-AI-607](../../security/risks/R-AI-607.md).
- **Managed projects get it as is**: the queue, the gate and sync runs are the control plane's, and the baseline ruleset already has `strict_required_status_checks_policy: false`.

## Consequences

- Good: one merge no longer costs every other open PR a sync, a full CI run and two review-agent runs; sync runs stop spending quota on PRs that merely fall behind.
- Bad: a semantic break between two PRs (each green alone, e.g. PR 613 + PR 625 on Dec 6) reaches `main` and holds the queue until a fix merges. Accepted by Andy over the alternatives.
- Worker sessions merge `main` only when GitHub shows a conflict (`ship-pr.md` step 10).
