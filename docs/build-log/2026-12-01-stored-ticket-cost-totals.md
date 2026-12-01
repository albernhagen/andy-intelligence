# 2026-12-01: Stored ticket cost totals (AI-455)

AI-455: Ticket and epic cost shows tokens and paid apart from subscription, from stored totals. First ticket of epic AI-454: Cost on tickets, epics and milestones.

- **Why:** Andy asked for token cost and estimates on each story, epic and milestone, and chose actuals first, then estimates.
- **What changed:** a ticket's and an epic's cost line shows paid dollars apart from subscription-equivalent dollars, and tokens in and out. An epic's cost no longer stops at 50 tickets.
- **How:** ADR-0183: Stored ticket cost totals. One small record per ticket, rewritten from its agent tasks each time one ends; built once per project from past tasks on first read. It amends ADR-0020: Rollups computed with Firestore aggregation queries for cost roll-ups over tickets.
- **Next:** AI-456: Milestones, the roadmap and board cards show cost; then AI-457: Cost estimates for unfinished tickets, epics and milestones.
- **Not covered:** chat turns (brief, plan, ideate, milestone interview) aren't tied to a ticket, so they aren't in any ticket's total.
