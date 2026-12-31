# Weekly summary

Once a project's weekly reviews of the week have landed, one Claude turn writes a short "state of the system" summary from the stored runs, trends and open findings (AI-593, ADR-0230): health (good, watch, poor), a headline, an overview, what changed since last week, the top 3 risks (each linking to its finding) and recommended next tickets. Managed projects get it with no step.

**What the product and its architecture gained (AI-1361, ADR-0660):** the same turn also reads the week's merged PRs (their release notes, newest 60) and writes **What you can do now** (up to 5 lines on what someone can do now that they couldn't, by capability) and **How it's built** (up to 5 lines on what changed in components, data, infrastructure or decisions, and why). Each line links to the PRs it rests on; the system builds those links from the release notes, never the model. Below them, the project's **model calls** cost: this week so far and the month so far, from the spend ledger (hosting is platform-wide, so it isn't split per project). Past weeks stay under **Earlier summaries**, so the history reads week by week.

| When         | Every 6-hour weekly review check: due once every weekly type with its switch on has this week's run and none is running; from Saturday (UTC) with whatever landed. None in a week whose every review was skipped or didn't apply (AI-1508) |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Model        | Chat step `summary-chat` in the Weekly reviews group (frontier, Fable, by default; AI-1046), per-project routing: Project settings → Models                                                                                                |
| Caps         | One summary per project a week, 2 tries, 1 written per check, $0.50 and 3,000 output tokens per turn, under the spend caps; one capped release-note read and 8 spend totals per project a week                                             |
| Off          | Chat off for the project (no Claude API route), or every weekly review off: no summary                                                                                                                                                     |
| Daily digest | The next sent digest names it once ("Weekly state of the system"), linking to it, with its What you can do now and How it's built lines and the cost (else the week's raw changes); a missed day carries it over                           |

While the project's Autopilot is on, the summary's recommended next tickets are filed as Ideas tickets when it is written (AI-943, [Autopilot](autopilot.md)): skipped when an open ticket has the title, at most 5 a week with the review findings, each logged with Undo.

**How it works:** the API's 6-hour weekly review check runs one Claude turn once a project's weekly reviews have landed. It reads the stored runs, trends, open findings and the week's release notes, writes the summary to the store, then adds the project's model spend.

**How to use:** nothing to do. Read it at the top of the project's Reviews page (`/p/<project>/reviews#summary`), earlier weeks under **Earlier summaries**; the all-projects grid shows each project's latest health. MCP `system_reviews` returns `summaries` (newest first), each with `product`, `architecture` (text and PR links) and `cost`. Turn the recommended tickets into tickets yourself.
