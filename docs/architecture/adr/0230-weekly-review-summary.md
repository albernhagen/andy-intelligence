---
title: "Weekly state-of-the-system summary: one capped chat turn per project and week, stored per week"
status: superseded by 0772 (weekly summary removed, AI-1536); was proposed, amended by 0754
date: 2026-12-07
---

# 0230 — Weekly state-of-the-system summary

AI-593 (epic AI-580, Andy's option C, Dec 6): after each week's reviews, a short agent-written summary per project, shown first on the Reviews page, returned by MCP and named in the daily digest once.

## Decision Outcome

| Topic   | Decision                                                                                                                                                                                                                                                                                                                               |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model   | One direct chat turn (ADR-0171) on the new chat step `summary-chat` (strong tier), per-project routing, through the chat gateway: a run, a spend reservation, settled from usage. No agent task: the input is the stored record, not the repo. No inline-vs-agent switch (ADR-0207): it has no agent form, as the milestone interview. |
| Trigger | The weekly review pass (ADR-0221) runs the summary pass after it, in the same delivery. Due when every live weekly type with its switch on has this week's run and none is in flight; from Saturday 00:00 UTC, when at least one applicable run landed, so a failing type never blocks the week.                                       |
| Input   | Per type: the latest run's verdict, date and summary (cut), open counts, the last two trend weeks; open findings worst first as refs `F1`… (≤ 30); last week's summary. Sent as escaped, untrusted data; no repo access, no fetch.                                                                                                     |
| Output  | Output tool `write_summary`, checked (`SystemReviewSummaryOutput`). Risks name a ref; the system resolves each to a stored finding and builds its link (`/p/<p>/reviews#finding-<type>-<id>`). Unknown or repeated refs are dropped. The model writes no link.                                                                         |
| Record  | `projects/{p}/systemReviewSummaries/{week}`: a `writing` claim (atomic), then `done` or `failed` with why. Server-only, like the review record. Only `done` rows show; history kept.                                                                                                                                                   |
| Caps    | One summary per project and week, 2 tries (a try the gateway refused before any call, or chat off, is given back; any other throw counts), 1 written per pass (the delivery's 60-second deadline), $0.50 and 2,000 output tokens per turn, one chat turn per project at a time, the spend caps (ADR-0191).                             |
| Digest  | Each project's latest summary no sent digest has named (written in the last 7 days) is one line under "Weekly state of the system"; marked `digestedAt` once a digest naming it is sent, so a missed day doesn't lose it and a re-run doesn't repeat it. News, not counted as a thing waiting.                                         |
| Managed | Every registered project, no step, no catch-up ticket.                                                                                                                                                                                                                                                                                 |

### Consequences

- Good: no new infra or credential; the chat gateway's spend and run plumbing is reused; links can't be forged by model output.
- Bad: one summary per pass means a fleet of N due projects takes up to N passes (6 hours each); fine for a handful of projects, revisit (own queued task per project) past that.
- Bad: a project with chat off gets no summary; the Reviews page says none is written yet.
- A retried pass delivery (past its 60-second deadline) is safe: `scheduleNext` is idempotent per pass time and `weekly.pass` skips recorded or in-flight types (ADR-0221); the summary's fresh `writing` claim makes the retry skip it.
