---
title: Remove the weekly summary
status: proposed (Andy picked set A of AI-1510 on 2026-12-31; accepted when AI-1536's PR merges)
date: 2027-01-01
supersedes: 0230 (weekly state-of-the-system summary), 0660 (its product, architecture and cost lines)
amends: 0463 (Autopilot files no summary tickets), 0384 (one step fewer in the Weekly reviews group), 0754 (no summary left to skip)
---

# 0772 — Remove the weekly summary

AI-1536, row 8 of `docs/spikes/AI-1510.md` (AI-1510: Plan what to remove to shrink the platform by a set amount). Once a week, one Claude turn per project wrote a health word, the week's story, the top 3 risks and suggested tickets from the stored weekly reviews. Every finding it named already stands on its own review card, and What changed lists the week's merges with no model call.

## Considered options

- **Keep it:** one more weekly model call per project, its own store and about 1,400 lines, for text that repeats what the same screen shows.
- **Remove What changed instead:** saves 581 lines and loses the only list of what merged.
- **Remove the summary** (chosen).

## Decision Outcome

- **The summary goes from the web, API and MCP.** The card on Insights → State, the **This week** column on All projects, and `summaries` in `GET …/system-reviews` and MCP `system_reviews`.
- **Nothing writes one.** The weekly review check no longer starts the `summary-chat` turn for any project, managed ones included.
- **The daily digest loses its "Weekly state of the system" section.** Its What changed item (each day's merges) stays.
- **Autopilot files only review findings.** The cap of 5 tickets a project a week stays. An earlier filing from a summary keeps its log entry and its Undo.
- **Stored data still reads.** `summary-chat` stays in `RunStep` as a retired step, for old agent tasks and routing configs. Stored summaries (`projects/{p}/systemReviewSummaries/{week}`) stay in the database; no code reads or writes them.

## Consequences

- Good: one model call a week per project, one store, one chat step and their tests fewer.
- Bad: Andy loses the week's overview and its cost line. Model spend still shows in Settings; risks show card by card.
- Bad: the stored summaries are left behind, a few small records per project. Deleting them is a hand step nobody needs.
