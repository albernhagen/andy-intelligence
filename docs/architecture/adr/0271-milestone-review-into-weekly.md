---
title: "Milestone-end review folded into the weekly reviews"
status: proposed
date: 2026-12-10
supersedes: 0200
amends: 0194 (a finished milestone no longer holds later ones), 0221 (the prompt names finished milestones)
---

# 0271 — Milestone-end review folded into the weekly reviews

AI-770 (epic AI-764, Andy's Dec 10 simplification pick). The milestone-end review (ADR-0200) ran 0 tasks on project AI in four weeks, while the weekly architecture, design and product reviews (ADR-0221) read the same repo against the same docs every week. Two review flows meant two places to decide findings, a fourth Needs-you decision kind, four MCP tools and a hold on the next milestone.

## Decision Outcome

| Topic               | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Removed             | The milestone-review flow: its service, store (`MilestoneReviewStore`, Firestore `projects/{p}/milestoneReviews`, left unread), REST routes, MCP tools (`milestone_review`, `start_milestone_review`, `decide_milestone_review_finding`, `mark_milestone_review_done`), procedure, the automatic start when a milestone's last epic reaches Done, its Needs-you rows and digest lines.                                                                                                                                                                                                                             |
| Milestones in order | A finished milestone holds nothing: the next starts when the previous one's last epic is Done (ADR-0194 as first written).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Weekly input        | Each weekly review's prompt carries `finishedMilestones`: approved milestones whose epics are all Done and whose newest epic update is at or after the type's previous run, less its 30-minute run timeout (its input was built when that task started), or in the last 7 days, oldest first, at most 5, each with its outcome and up to 20 epics. Reads: one milestone list, one ticket read per approved milestone (at most 20, else none named). A failed read names none and the review still starts. The procedures open `summary` with "Covers milestone …" and check what it shipped first.                 |
| Past findings       | Milestone-review runs already in the system review record (ADR-0218) stay. They no longer count as a type's latest run, age or trend; the Reviews page lists them under **Earlier milestone-end reviews** (folded, open count shown) and MCP `system_reviews` returns them as `milestoneReviews`. Their findings are decided on the run, like any other. They are retired history: they raise no Needs-you alert and feed no weekly summary, and they list from the project's newest 100 stored runs, so they age off the page after roughly six months of weekly runs (the rows stay stored and decidable by id). |
| Run step            | `milestone-review` stays in `RunStep` (`RETIRED_STEPS`) so runs and routing configs stored before still parse; nothing starts it and Models doesn't list it.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### Consequences

- Good: one review flow, one place to decide findings, four fewer MCP tools, no fourth decision kind in Needs-you.
- Good: no extra spend when a milestone finishes; the week's reviews cover it within 7 days.
- Bad: a milestone's review can come up to a week after it finishes, and as part of a broader review rather than a dedicated one.
- Bad: "finished since the previous run" reads the epics' last update time, so a later edit of a done epic can name its milestone again; harmless (one extra line of input).
