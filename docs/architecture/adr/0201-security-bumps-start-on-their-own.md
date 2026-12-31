---
title: Each security alert group with a fix starts one bump ticket on its own, per-project switch on by default, deduped and capped at 3 a day
status: accepted, amended by 0716 (an alert leaves Needs-you while its bump is moving)
date: 2026-12-04
---

# 0201 — Security bumps start on their own

AI-518. Andy, 2026-12-04: "that kind of manual work isn't going to be easy to do with multiple managed projects. That concept should be automated. Automation needs to be the default in this platform." Builds on AI-514's alert groups (one Needs-you row per repo and package, with the version that clears them).

## Decision Outcome

| Topic          | Decision                                                                                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What starts    | One chore ticket in the group's project, in Up next: "Bump <package> to <version> (security)" (the repo added when the project has more than one), sized S with criteria, so refine and the build agent take it like any other ticket.                              |
| Switch         | `Project.autoBump`, on by default (projects stored before it read as on). Settings page (Automation) and MCP `set_auto_bump`; changes are logged like every setting.                                                                                                |
| Dedupe         | One open bump per group (its ticket not Done, Cancelled or archived). Automatic: once per group and fix version; a bump that ended with the alerts still open waits for Andy.                                                                                       |
| Cap            | 3 automatic bumps per project per rolling 24 hours (ADR-0191: the spend is automatic). Start bump by hand has no cap of its own; the dial and spend caps still bound the builds.                                                                                    |
| Manual         | Start bump on the inbox row (and MCP `start_bump`) when auto is off, capped or already tried that version. Owner only.                                                                                                                                              |
| When it runs   | On each alerts read that misses a 60 s per-project cache (Needs-you, the header count, MCP `list_needs_me`) and after a project's default branch moves (webhook). No new scheduler job.                                                                             |
| Record         | `DependencyBumpLedger`: one Firestore document per project (`config/dependencyBumps-<project>`), last 100 bumps, updated in a transaction; a bump is reserved before its ticket is created, so two instances can't both start it or pass the cap.                   |
| Untrusted text | The ticket carries the package, ecosystem, versions, repo, alert numbers and link, never the advisory's summary: it is the host's text and the build agent reads the ticket. The names it does carry must match a plain name or version pattern, or no bump starts. |

### Consequences

- Good: a managed project's alerts turn into bump PRs without a click; Andy sees the ticket from the row.
- Bad: a read can write (a ticket). It is bounded by the cache, the dedupe and the cap, and logged.
- Bad: with no inbox read and no push, a new alert waits; a scheduler job (Terraform) can follow if that proves slow.
