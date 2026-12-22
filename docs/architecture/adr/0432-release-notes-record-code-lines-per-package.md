---
title: Release notes record non-test code lines per package for the weekly architecture review
status: proposed (AI-1034; accepted when Andy merges its PR)
date: 2026-12-22
amends: 0287
---

# 0432 — Release notes record code lines per package

AI-1034. Andy wants less code over time, so the weekly architecture review (ADR-0221) reports each package's net non-test source lines for the week. The ticket allows no new GitHub reads and no paid model calls for it, and the review's checkout is shallow (one commit), so the agent can't count the week from git history.

## Decision Outcome

- `ReleaseNote` gains `codeLines`: per package, the non-test source lines (`isNonTestSource`) the merge added and removed, taken from the changed-file list the recorder already reads at merge. A package is a workspace child (`packages/<name>`, `apps/<name>`, `services/`, `libs/`, `modules/`), else the top folder, else `.` for root files.
- Unknown is never zero. A package with a file that came without line counts, or a source file moved between packages, has null counts. The whole field is null when the file list wasn't read in full, names more than 50 packages, or the note predates AI-1034 (no backfill).
- The architecture review's `prepare` reads the last 7 days' notes (one capped query, 200 notes) and sums them into the prompt's `context.codeLines`; the procedure puts one line in the summary. It never raises a finding or gates anything.

## Consequences

- No new trust boundary: package names are paths from the code host's file list, capped like links; counts are numbers.
- The first weeks after this ships show earlier merges as "not counted".
- Managed projects get it with no step: the control plane computes it from their release notes.
