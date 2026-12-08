# Weekly summary

Once a project's weekly reviews of the week have landed, one Claude turn writes a short "state of the system" summary from the stored runs, trends and open findings (AI-593, ADR-0230): health (good, watch, poor), a headline, an overview, what changed since last week, the top 3 risks (each linking to its finding) and recommended next tickets. Managed projects get it with no step.

| When         | Every 6-hour weekly review check: due once every weekly type with its switch on has this week's run and none is running; from Saturday (UTC) with whatever landed |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model        | Chat step `summary-chat` (strong tier by default), per-project routing: Project settings → Models                                                                 |
| Caps         | One summary per project a week, 2 tries, 1 written per check, $0.50 and 2,000 output tokens per turn, under the spend caps                                        |
| Off          | Chat off for the project (no Claude API or subscription chat route), or every weekly review off: no summary                                                       |
| Daily digest | The next digest names it once ("Weekly state of the system"), linking to it                                                                                       |

**How to use:** nothing to do. Read it at the top of the project's Reviews page (`/p/<project>/reviews#summary`), earlier weeks under **Earlier summaries**; the all-projects grid shows each project's latest health. MCP `system_reviews` returns `summaries` (newest first). Turn the recommended tickets into tickets yourself.
