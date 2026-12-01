# Cost per task

From report usage: tokens, quota delta, API-price cost estimate (rates: `packages/domain/src/cost.ts`); no usage: unknown, never $0. Per-task page: model, status, times, cost, outcome, gate, plan, checks, links.

Totals per ticket and per epic (AI-455), over finished agent tasks:

| Figure       | Meaning                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Paid         | Money spent: tasks on a pay-per-use provider (`claude-api`, `openrouter`)                                                               |
| Subscription | What subscription tasks would have cost at API prices: an estimate, not money spent                                                     |
| Tokens       | In (input plus cache read and write) and out                                                                                            |
| Unknown      | Finished tasks with no cost; counted, never added as $0                                                                                 |
| Partial      | An epic only: some tickets' totals may be missing (more than 50 had no stored record; ADR-0183). It fills in as the panel is read again |

An epic sums its tickets that aren't Cancelled, from totals stored per ticket when an agent task ends (ADR-0183: Stored ticket cost totals), so it has no ticket limit.

**How to use:** Ticket panel (cost line; an epic's is on its Tickets list); Activity (a task: `/p/AI/runs/<id>`); MCP `status` (`cost`, and `epic.cost` for an epic); `GET /api/tickets/{key}`, `GET /api/projects/{id}/tickets/{id}/epic`
