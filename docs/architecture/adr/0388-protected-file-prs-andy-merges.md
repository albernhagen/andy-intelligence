---
title: PRs that change protected files merge only by Andy's own Merge, and show him what to review
status: proposed (AI-733; Andy chose "keep the web Merge button as Andy's only path" on the ticket; accepted when he merges its PR); amended by 0620 (Andy merges a kept PR on GitHub or with Merge all)
date: 2026-12-21
supersedes: 0224 (Narrow kept paths), once the kept-path widening lands
---

# 0388 — PRs that change protected files merge only by Andy's own Merge

AI-733, part of AI-732 (letting build agents write protected paths). Today build agents can't edit a protected path at all: the executor profile (`platform/executor/profile.json`) denies it and the publish job refuses the patch. Once AI-732 lifts that denial, the merge rule alone must keep those PRs for Andy, in every mode.

## Decision Outcome

| What                      | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which paths               | Kept: `KEPT_PATHS` (`packages/domain/src/merge-paths.ts`), to be widened (pending Andy's hand edit; not done yet, so ADR-0224's list is in force today) to every path the executor profile denies today (`.github/**`, `CODEOWNERS`, `platform/executor/**`, `platform/actions/**`, `scripts/review-*.mjs`, `infra/**`, `.terraform-version`, `.mcp.json`, `.claude/**`), plus any path the base branch's CODEOWNERS names. The list will outlive the denials: a test, added with the widening, will tie it to the profile while the denials exist. |
| Where the facts come from | The PR files API, renames under both names; CODEOWNERS from the base branch, never the PR's head. PR title, body, labels and comments are never read for this. A file list cut short, or CODEOWNERS failing to load for any reason but not existing, holds the PR. No CODEOWNERS: `KEPT_PATHS` alone.                                                                                                                                                                                                                                               |
| Who merges                | Andy, through the web app's Merge button (ADR-0157), in every merge mode (manual, low-risk, all-clean, epic). MCP `merge_pr` refuses a kept PR for every caller, naming the files: coordinator and cloud sessions call it through Andy's own MCP sign-in, so the server can't tell his call from a session's, and a caller check would let sessions merge kept PRs.                                                                                                                                                                                 |
| What Andy sees            | The Needs-you merge card lists **Protected files: Andy reviews**, grouped by kind (workflow, agent rules, git hooks, other), each file once, at most 50 and a count of the rest (`protectedFileList`), with one line on why it waits, in place of the generic kept-path text. The existing merge-wait Needs-you reason is reused.                                                                                                                                                                                                                   |

## Consequences

- Kept paths grow back from ADR-0224's narrow list to the full denied set; more PRs wait for Andy. That is the point: build agents may soon write them.
- `merge-paths.ts`, `gate*` and both CODEOWNERS files are themselves kept, so a build agent cannot make the `KEPT_PATHS`, CODEOWNERS and gate edits. AI-733's build shipped the list builder, the card and these docs; the kept-list widening and its drift tests need Andy's hand or AI-732's profile change first.
