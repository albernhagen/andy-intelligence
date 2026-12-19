# Threat model: Paid model spend

Paid model calls and agent tasks (M10: Paid models + spend caps, ADR-0129, design: [`spend-and-caps.md`](../architecture/spend-and-caps.md)). Risk: [R-AI-227](risks/R-AI-227.md). PRs that change this area update this file. Built: the Firestore spend ledger and gate (AI-247, AI-248), the global and project caps and paid Claude API chat turns (the OpenRouter adapter was removed by ADR-0273: Remove unused agent tools and providers; [`model-gateway.md`](model-gateway.md)) ([`chat.md`](chat.md)). The Anthropic key lives in Secret Manager (`claude-api-key`); the credentials below marked planned are not yet set.

## Credentials (planned)

| What              | Grants                                | Where (planned)                                                                                                                                                      |
| ----------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic API key | Spend up to the workspace spend limit | Repo secret `ANTHROPIC_API_KEY`, read by the Claude executor only for `claude-api` runs (AI-260); key and limit: AI-267: M10.16. Risk: [R-AI-260](risks/R-AI-260.md) |

Never in the repo, a log, a prompt or the UI. Each provider limit is at or below our monthly cap.

## Threats

| Threat                                                               | Mitigation                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runaway spend: a loop, retries or many tasks overnight               | Reserve before start against per-task, daily and monthly caps, atomically; refused means not started; provider limit as a second layer. Up to 8 paid tasks may run at once (ADR-0248: pay-per-use reads as quota ok); each still reserves first, so concurrency can't pass a cap. |
| A cap that silently doesn't apply (unreadable ledger, missing price) | Fail closed: no paid call; unknown usage and stale reservations count in full.                                                                                                                                                                                                    |
| A leaked key used outside the control plane                          | Provider limit bounds it; key only in Secret Manager or a repo secret; rotate per runbook.                                                                                                                                                                                        |
| Prompt injection steering a paid task to spend more                  | The per-task budget is set by the control plane from the reservation, not by the agent. The harness checks it between turns (a soft cap); the provider limit is the hard stop.                                                                                                    |
| A project raising its own cap                                        | Project caps can only be lower than global; owner-only settings routes; every change is a ConfigChange.                                                                                                                                                                           |

## Stored cost totals (AI-455, ADR-0183: Stored ticket cost totals)

Firestore `ticketCosts` and `ticketCostBuilds` hold derived cost figures only (no secret, no prompt); server-only like every collection, read through the signed-in, project-scoped epic route and MCP `status`. No new trust boundary. Caps (ADR-0028): 2,000 records a read (`MAX_COSTED_TICKETS`), one build of at most 5,000 ended tasks per project per instance (`MAX_COST_BUILD_RUNS`), 50 fills a read (`MAX_COST_FILLS`), a filled total reused for 5 minutes per instance (`FILL_REUSE_MS`).

Firestore `dashboardDays` (AI-624, ADR-0227) holds derived dashboard figures per project and day (no secret, no prompt); server-only, read through the signed-in dashboard routes and MCP `dashboard`, scoped to readable projects. No new trust boundary. Caps (ADR-0028): a task end is one small update (marks its day dirty, no read); a dashboard read rebuilds at most 60 days (`MAX_DAY_FILLS`), each reading at most 2,000 ended tasks (`MAX_DAY_RUNS`), one rebuild per project and day at a time per instance, and none for a minute after a failed one (`FILL_RETRY_MS`). Firestore `ticketStageMoves` (AI-625, ADR-0228) holds each ticket's stage moves, copied from its history (no free text); same access and scoping; at most 2,000 history reads per dashboard read.

Firestore `ticketSnapshots` (AI-903, ADR-0302) holds a copy of each project's tickets (titles, bodies, the same fields as `tickets`), gzipped; server-only like every collection, read and written only by the control plane's ticket snapshots, which serve readers after their own project-access check. No new trust boundary. Caps (ADR-0028): 20,000 tickets and 8 parts of 900 KB a snapshot (a bigger one isn't stored), one store per project per instance every 10 minutes after a change.

Firestore `prOutcomes` (AI-626, ADR-0229) holds each PR's failed-check flags, merge time and ticket key (no secret, no PR text), written only from verified GitHub webhook deliveries; server-only, read by dashboard day rebuilds. No new trust boundary. Caps (ADR-0028): a failed check marks at most 3 PRs (`MAX_PRS_PER_CHECK`) after two cached GitHub reads; a PR keeps at most 50 review failures; a day's rebuild lists at most 2,000 merged PRs.
