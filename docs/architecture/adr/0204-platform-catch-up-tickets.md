---
title: Platform changes that managed repos must adapt to by hand open one catch-up ticket per project, declared in catch-up.json, on by default, once each and capped at 3 a day
status: accepted
date: 2026-12-04
---

# 0204 — Platform catch-up tickets

AI-522. Andy, 2026-12-04: "when there are core changes to the platform, it could simply create auto build tickets for managed projects for them to catch up as needed." The baseline update PR (ADR-0192, ADR-0202) copies files; it can't adapt a repo's own config or code (e.g. AI-513's vitest `isolate: false` for existing repos). Pattern follows ADR-0201 (security bumps).

## Decision Outcome

| Topic        | Decision                                                                                                                                                                                                                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Declared in  | `platform/baseline/catch-up.json` (schema `CatchUpManifest`): `id` (permanent), `title`, `source` ticket, `body`, `acceptanceCriteria`, `appliesIf` and `doneIf` file checks (`{ path, contains? }`). A kept path (ADR-0124): Andy merges every entry.                                                                                                  |
| Declaring    | In this repo a PR description names its entries on a `Catch-up:` line (or `none`); the release-note check fails only an id not in the file. A missing line reads as `none`, so automated PRs never go red. Managed repos never see that rule.                                                                                                           |
| What opens   | One chore ticket per entry in each managed project (a repo other than the source), in Up next: "Catch up: <title>", the entry's body and criteria plus the repos. Only when an `appliesIf` check holds (none: always) and no `doneIf` check holds, in any of 5 repos.                                                                                   |
| Switch       | `Project.autoCatchUp`, on by default (stored projects read as on). Settings → Automation and MCP `set_auto_catch_up`; logged like every setting.                                                                                                                                                                                                        |
| Dedupe       | Automatic: once per project and entry, ever. By hand (Start catch-up on Baseline, MCP `start_catch_up`, owner only): while no ticket for it is open.                                                                                                                                                                                                    |
| Cap          | 3 automatic catch-ups per project per rolling 24 hours (ADR-0191). By hand: no cap of its own; the dial and spend caps still bound the builds.                                                                                                                                                                                                          |
| When it runs | After the source's default branch moves (webhook; sweeps the first 20 managed projects, waited on at most 3 s, logging any skipped: those catch up on their own main's next move or Baseline read), after a managed repo's moves (that project), and on each Baseline read (web, MCP `baseline_status`) that misses a 60 s cache. No new scheduler job. |
| Record       | `CatchUpLedger`: one Firestore document per project (`config/catchUps-<project>`), last 200 records, transactional reserve-then-create as ADR-0201.                                                                                                                                                                                                     |
| Shown        | Project settings → Baseline lists each entry: Ticketed (linked), Pending, Done, Not needed or Unknown, with a note and Start catch-up. MCP `baseline_status` returns the same as `catchUps`.                                                                                                                                                            |

### Consequences

- Good: a platform change reaches existing managed repos as normal tickets that refine and auto-build take, with no per-repo click.
- Good: new projects skip entries their starter already meets (`doneIf`).
- Bad: a Baseline read can write (a ticket), as ADR-0201's alert reads; bounded by the dedupe, the cap and the switch, and logged.
- Bad: an entry whose `doneIf` can't be expressed as a file check opens a ticket even where it is done; the ticket tells the agent to change nothing then.
