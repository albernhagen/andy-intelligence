---
title: The review agents run on every PR the App opens, on its own branch prefixes; the App's non-build PRs are formatted and carry a release note
status: proposed
date: 2026-12-05
amends: 0141
---

# 0206 — App PRs get a real review and pass the repo's own checks

AI-529: App PRs pass the managed repo's own checks. Found on MEDI PRs 6, 8, 9 and 10.

## Context and Problem Statement

ADR-0141 lets the control-plane App start a review only on `agent/*` branches. The App also opens baseline PRs (`baseline/*`), architecture PRs (`architecture/*`), brief PRs (`brief/*`) and spec drafts (`ideate/*`). On those, both review agents refuse the run and fail, so Andy adds `review-accepted` and `security-accepted` by hand.

Those PRs also failed the repo's own checks: generated Markdown wasn't Prettier-formatted, the baseline's `eslint.preset.js` had an unused binding that a repo's own ESLint config rejects, and most descriptions had no release-note block (ADR-0121), which the baseline's `release-note` check requires.

## Considered Options

1. **Allow the App on its own branch prefixes** (`agent/ baseline/ architecture/ brief/ ideate/`).
2. **Open every App PR on an `agent/*` branch.** Breaks code that finds PRs by prefix (one open `baseline/*` PR per repo, ADR-0202; an open brief PR holds edits, AI-484) and the build-only meaning of `agent/` (sync, CI fixer).
3. **`allowed_bots` set to the App everywhere** (rejected in ADR-0141: it reviews every re-sync).

## Decision Outcome

Option 1, plus a pre-PR step for every non-build PR the App opens.

**Review.** `agent-review-prepare`'s `agent-branch-prefix` input is now a space-separated list, by default `agent/ baseline/ architecture/ brief/ ideate/`. `allowed-bots` is the App's login only when `github.actor` is the configured `agent-bot` and the head branch starts with one of them, matched literally; a prefix must end with `/`. Everything else in ADR-0141 is kept: any other bot, and the App on any other branch, gets `""` and fails closed; the review agent keeps Read/Glob/Grep and reads the diff as untrusted data. `epic/*` is left out: the App pushes story merges to it, and each push would cost a review.

The guard against self-approval stays: the App never reviews or approves its own PR. The reviewers are the review agents, and merge rules don't change: kept paths (workflows, ADRs) and brief, architecture and spec PRs are still Andy's to merge.

**Pre-PR step** (`apps/api/src/github/pre-pr.ts`, on `proposeFile` and `proposeFiles`):

- Every proposed Markdown file is formatted with Prettier using the target repo's own options from its default branch (`.prettierrc`, `.prettierrc.json` or `package.json`, JSON only). Only plain layout options are taken; plugins and overrides are dropped, so nothing in the repo's config is loaded or run.
- Each generator writes its own release note (`withReleaseNote`); if a description still has none that passes, a generic one from the title is added.
- Baseline files are not reformatted: they are exact copies, and drift is an exact comparison (ADR-0192). They are checked at the source instead: a test checks every file the baseline can write against the baseline's Prettier config, and its JavaScript against ESLint's recommended rules with no project config.

### Consequences

- App PRs get both reviews on every App push, including base-branch syncs (no carry-forward, as for agent PRs). Each generator is capped already (ADR-0191: one open baseline PR per repo, brief and architecture slots).
- Managed repos get the review change with their next baseline update PR (both workflows pin the action). The pre-PR step is control-plane code and applies to every project at once.
- A repo with a YAML or JavaScript Prettier config gets Prettier's defaults; the `prettier --check` failure then names the file.
