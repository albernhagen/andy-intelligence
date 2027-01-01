---
title: "Weekly summary says what the product and its architecture gained, with the week's model cost"
status: superseded by 0772 (weekly summary removed, AI-1536); was proposed
date: 2026-12-29
---

# 0660 — Weekly summary: product and architecture lines, and cost

AI-1361 (Andy, Dec 29): Andy no longer follows single PRs, so he needs a weekly, per-project account of what each system has become. Managed projects too.

## Considered options

- **A new weekly digest** (own job, own store, own email): a second weekly model call and a fourth place to read about changes.
- **Extend the weekly summary (ADR-0230)** (chosen): the same turn already runs weekly per project, is stored per week with history, shows on Insights → State, is named in the daily email and is returned by MCP `system_reviews`. It only lacked the week's merges.

## Decision Outcome

| Topic  | Decision                                                                                                                                                                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Input  | The summary week's release notes (Monday 00:00 UTC to the write), one capped read, newest 60 sent as refs `N1`… with their What changed group (product, tech, both, other) and note text cut to 240 characters. Untrusted, escaped like the rest. |
| Output | `product` and `architecture`: up to 5 lines each, `{ text, refs }`. The system resolves refs to the week's PRs (number, PR URL, ticket key); unknown or repeated refs are dropped, URLs in text removed. The model writes no link.                |
| Cost   | The project's model spend: 7 daily totals from the spend ledger (Monday to the write) plus the month so far, read after the turn so it includes the summary's own call. A failed read stores null. Hosting is platform-wide, so it isn't here.    |
| Record | Additive fields on `systemReviewSummaries/{week}`: `product`, `architecture`, `notes` (`read`, `total`), `cost`. Older rows read with empty lines and null.                                                                                       |
| Caps   | Unchanged: one turn per project and week, $0.50 per turn, 2 tries. Output tokens 2,000 → 3,000 so the longer answer fits. No new job, store or model call.                                                                                        |
| Shown  | Insights → State summary card (latest and earlier weeks), the daily digest's weekly item (these lines and the cost replace the raw change list when present), MCP `system_reviews`.                                                               |

## Consequences

- The week's story is only as good as its release notes; merges with no note are sent by title.
- A week with more than 60 merges is told from the newest 60; `notes` records how many were read.
