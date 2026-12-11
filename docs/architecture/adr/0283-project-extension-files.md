---
title: Managed projects add their own CI jobs and git hooks in project-owned extension files the platform files never write
status: proposed (accepted when merged)
date: 2026-12-11
amends: 0202 (an update PR stops, naming the clash, when a project extension file reuses a platform job or hook name)
---

# 0283 — Project extension files

AI-772: platform files update PRs on a managed repo each removed the `check-go` job its project had added to `.github/workflows/ci.yml` and the Go hooks it had added to `lefthook.yml`. Both files are platform-owned (managed): an update rewrites them whole (ADR-0202). Reviews blocked all four PRs.

## Considered Options

1. **Separate project-owned files** the platform files never write: `.github/workflows/ci-project.yml` (a workflow of its own) and `lefthook-project.yml` (pulled in by the platform `lefthook.yml` with lefthook's `extends`). Andy chose this (ticket question, 2026-12-11).
2. **Merge project jobs and hooks into the managed files** on each update. Needs a YAML merge of workflows the App can't verify, and every later change to the managed file risks a merge conflict in each repo.
3. **`keep-local` on `ci.yml` and `lefthook.yml`** (ADR-0217). Keeps the project's additions but stops every later platform change to those files.

## Decision Outcome

Option 1.

- `platform/baseline/extensions.mjs` lists the two paths. They are never in the manifest, so they are never written, never drift and never reported.
- The platform `lefthook.yml` has `extends: [lefthook-project.yml]`; lefthook (2.x) merges it and ignores a missing file. GitHub runs every workflow file, so `ci.yml` needs no change.
- `planBaselinePr` reads both files (2 more reads; the most a repo now needs is 49 of the 50-read cap) and throws when a project job ID or job `name`, or a hook step name under the same hook, equals a name in the platform files it would sit next to (minus off and keep-local paths). Lefthook merges by step name, so a clash would replace a platform step; a job named like a required check could pass for it. The error names each clash (at most 10, the rest counted), as inline code, since names are repo content.
- Names are read with a small indent-based reader, not a YAML library: the baseline CLI ships with no runtime dependencies.

## Consequences

- Updates keep project jobs and hooks and still deliver every platform change to `ci.yml` and `lefthook.yml`.
- A project that already put jobs into `ci.yml` moves them to `ci-project.yml` itself; the update doesn't migrate them.
- Only `ci-project.yml` is checked for clashing job names. A job in any other project workflow can still share a required check's name, as before this ADR.
- The CLI's `files` command (`baseline.mjs`, a kept path) writes managed files without this check; it keeps extension files too, since it never writes their paths.
