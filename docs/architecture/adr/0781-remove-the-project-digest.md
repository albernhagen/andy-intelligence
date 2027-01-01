---
title: Remove the project digest and its summary
status: proposed (Andy picked set A of AI-1510 on 2026-12-31; accepted when AI-1535's PR merges)
date: 2027-01-01
supersedes: 0081 (daily digest), 0137 (digest summary)
---

# 0781 — Remove the project digest and its summary

AI-1535, row 4 of `docs/spikes/AI-1510.md` (AI-1510: Plan what to remove to shrink the platform by a set amount). The digest answered "what happened in this project since yesterday", with a short summary on top that a daily agent task wrote. The web stopped showing it in AI-775, so only Claude sessions could still read it.

## Considered options

- **Keep it:** about 3,000 lines, one store and one agent step, for an answer `whats_new`, `now` and the daily Needs-you email mostly give.
- **Remove only the summary:** ends the agent task, but keeps the larger half of the code for a tool with no web screen.
- **Remove both** (chosen).

## Decision Outcome

- **MCP `digest` and `retry_digest_summary` go,** with `GET …/digest`, `POST …/digest/summary/retry` and the code behind them.
- **Nothing starts the `summarize` step.** Its procedure, executor profile entry and the executor's no-tools mode, which only it used, go too. The executor refuses a `summarize` task, so an old control plane can't start one with more tools than it had.
- **The daily Needs-you email stays,** with Autopilot's choices and, on Mondays, the weekly Needs-you report. In flight keeps its dry run of what auto-build starts next.
- **Stored data still reads.** `summarize` stays in `RunStep` as a retired step, for old agent tasks and routing configs. One that is running during the deploy ends normally; its answer is not stored.
- **Stored summaries** (`projects/{p}/digestSummaries`, `digestSummaryDays`) stay in the database; no code reads or writes them.

## Consequences

- Good: one agent step, one store, two API routes and two MCP tools fewer.
- Bad: no single list of a project's open PRs with why each waits, over MCP. `status` says it per ticket and `list_in_flight` for PRs in review.
- Bad: a cleared quota reading no longer shows anywhere as an event; the record of who cleared it, and when, is kept in the store.
- Bad: the stored summaries are left behind, at most one small record per project per day.
