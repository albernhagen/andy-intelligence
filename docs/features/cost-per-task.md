# Cost per task

From report usage: tokens, quota delta, API-price cost estimate (rates: `packages/domain/src/cost.ts`); no usage: unknown, never $0. Per-task page: model, status, times, cost, outcome, gate, plan, checks, links.

Totals per ticket, epic and milestone (AI-455, AI-456), over finished agent tasks:

| Figure       | Meaning                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Paid         | Money spent: tasks on a pay-per-use provider (`claude-api`)                                                                             |
| Subscription | What subscription tasks would have cost at API prices: an estimate, not money spent                                                     |
| Tokens       | In (input plus cache read and write) and out                                                                                            |
| Unknown      | Finished tasks with no cost; counted, never added as $0                                                                                 |
| Partial      | An epic only: some tickets' totals may be missing (more than 50 had no stored record; ADR-0183). It fills in as the panel is read again |

An epic sums its tickets that aren't Cancelled, from totals stored per ticket when an agent task ends (ADR-0183: Stored ticket cost totals), so it has no ticket limit. A milestone sums its epics. Board cards, roadmap rows, the milestone page and the milestone map show the same totals (AI-456); a card or row shows `$0.42 paid + ~$1.50 so far`, the full line (`Cost so far: …`) as its tooltip. An epic's own agent tasks draft its plan and tickets, so its panel labels them `Drafting cost so far` (AI-516).

**How it works:** the API turns each agent task's reported usage into a cost with the rates in `packages/domain/src/cost.ts`. It stores totals per ticket when a task ends and sums them for epics and milestones on read.

**How to use:** Ticket panel (cost line; an epic's is on its Tickets list); Activity (a task: `/p/AI/runs/<id>`); Board card; Roadmap and milestone page; MCP `status` (`cost`, and `epic.cost` for an epic), `board`, `roadmap`, `milestone_map` (`cost`); `GET /api/tickets/{key}`, `GET /api/projects/{id}/tickets/{id}/epic`
