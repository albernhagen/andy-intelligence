---
title: Autopilot files weekly review findings and next tickets in Ideas
status: accepted, amended by 0772 (no summary tickets any more)
date: 2026-12-22
---

# 0463 — Autopilot files weekly review findings and next tickets in Ideas

AI-943, step 3 of epic AI-938. Weekly review findings and the weekly summary's recommended next tickets waited for Andy to press Create ticket.

## Decision Outcome

While a project's Autopilot is on, the platform files them itself as tickets in Ideas, logged in the Autopilot log with Undo:

- A weekly review that stores an open high or critical finding files it through the same path as Create ticket (`SystemReviewsPage.decide`), so the finding is marked ticketed with its ticket key.
- A weekly summary that is written files each of its recommended next tickets.
- A candidate whose title matches an open ticket is skipped. At most 5 are filed per project per week (`REVIEW_FILINGS_PER_WEEK`), undone ones counted. The new action kind `file_review_ticket` has its own cap and uses none of the shared 10 a day.
- Undo cancels the ticket and opens the finding again. It is refused once the ticket left Ideas. Autopilot never files an undone finding a second time.

Medium and low findings and dismissals stay Andy's. The ticket starts nothing: refining and building stay under their own switches and caps. Finding and summary text is model output, but it lands only as ticket text in Ideas, which Andy or the refine step reads like any ticket. The `autopilot` actor gains no new owner action: `SystemReviewsPage.decide` already needs `start_run`, which it has.

### Consequences

Ideas can fill with machine-filed tickets; the weekly cap of 5 and the open-title check bound it.
