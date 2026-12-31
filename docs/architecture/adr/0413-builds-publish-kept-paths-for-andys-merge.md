---
title: Build tasks publish kept-path changes on a PR only Andy merges
status: proposed (AI-873; accepted when Andy merges its PR); amended by 0718 (the profile no longer denies `infra/`); amended by 0731 (a fix may edit a kept path its PR already changes)
date: 2026-12-22
amends: 0124 (kept kinds: a build may now change them), 0224 (build agents may edit kept paths the profile doesn't deny)
---

# 0413 — Build tasks publish kept-path changes on a PR only Andy merges

AI-873. Until now a build agent could not edit any path CODEOWNERS lists (the kept paths, ADR-0124): the executor profile turned each pattern into an `Edit` deny, and the publish job refused a patch touching one. A ticket that needed such a change (an `AGENTS.md` rule, a gate fix) failed as `executor_limit` or `sandbox_blocked`, which then filed a "Fix platform" ticket for something that is not a platform bug. Andy had to make the change by hand.

## Decision

- **Two lists, not one.** The publish job now separates the profile's any-depth `Edit` denies (`platform/executor/profile.json`: `.github/`, `CODEOWNERS`, `.claude/`, `platform/executor/`, `platform/actions/`, `scripts/review-*.mjs`, `infra/`, `.terraform-version`, `.mcp.json`, `.git/`) from the rest of the base branch's CODEOWNERS paths. The first list is still refused in every run: those files are run with credentials by PR jobs, or steer the agent itself.
- **Allowed kept paths** are every other CODEOWNERS path, for example `AGENTS.md`, `CLAUDE.md`, `packages/domain/src/merge-*`, `packages/domain/src/gate*`, the kept procedures and baseline files. No extra list is kept: Andy chooses by editing CODEOWNERS and the profile, both of which are themselves kept.
- **Build only.** `scripts/executor-profile.mjs` drops the CODEOWNERS `Edit` denies for the `build` step (`KEPT_PATH_STEPS`); the profile's own denies stay. Sync and fix tasks keep every CODEOWNERS deny, and their publish still refuses every kept path.
- **The PR says so.** When a build changes an allowed kept path, the PR body opens (after the ticket link) with "Only Andy merges this PR", lists the kept files (up to 50, then a count), and adds a line to Risks. The job log counts them.
- **The gate holds it; no gate change.** The gate reads CODEOWNERS from the base branch, never the PR, so a kept path is a `protected_path` veto and `kept_path` merge reason in every merge mode, and `merge_pr` refuses it (ADR-0388). A PR held only for that reaches To merge (AI-872). A test (`packages/domain/src/kept-path-builds.test.ts`) holds this.

## Considered options

| Option                                                            | Cost                                                                                |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Allow every CODEOWNERS path the profile doesn't deny (chosen)** | No new list; the profile and CODEOWNERS already say what stays out                  |
| A separate allow-list of kept paths in the publish script         | A third list to keep equal with CODEOWNERS and `KEPT_PATHS`; the script is not kept |
| Keep refusing; Andy edits kept files by hand                      | Each such ticket fails, files a false platform fix and waits on Andy's hands        |

## Consequences

- Good: tickets that change agent rules, gate code or kept procedures build like any other and wait in To merge. No false platform fixes for them.
- Bad: a steered build agent can now propose changes to files that decide who merges or how a PR is judged. Only Andy's merge stops them, so his review of that diff is the control. The PR names each kept file at the top so it can't be missed. Review procedures run from the platform's checkout, never the PR's, so the change can't weaken its own review. Risk: [R-AI-873](../../security/risks/R-AI-873.md).
- A sync or fix on such a PR that needs to touch a kept file is still refused; Andy makes that change by hand.
- Open for Andy: the ticket's question (which kept paths) was unanswered, so this takes every one the profile doesn't deny. To narrow it, add an `Edit` deny to `platform/executor/profile.json`. Comments in kept files still say build agents can't edit any CODEOWNERS path (`.github/CODEOWNERS` line 7, the profile's `$comment`); fix them by hand.
- Managed projects get the same behavior from the shared executor; their own CODEOWNERS decides what is kept.
