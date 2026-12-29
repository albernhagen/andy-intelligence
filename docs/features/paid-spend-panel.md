# Paid spend panel

At the top, **This month: $X of $20** is the whole platform's cost so far this month: model spend for all projects plus hosting, as the cloud billing budget last reported it (a few times a day; "not reported yet" early in a month, never $0). Development agents on the subscription are not counted. The target is Andy's (Dec 29, ADR-0654): models are capped at $10 a month, hosting has a $10 budget. MCP `get_spend` returns the same as `platform` (AI-1351).

Dashboards shows **Paid spend**: today and month to date for each project and for all projects, against the caps in force, with the share used (highlighted at 80% and at the cap). Spend the ledger can't read shows as unknown, never $0. Pay-per-use models only; subscription usage stays in the quota banner (AI-257: M10.9: Spend panel and cap alerts). Below it, **By provider** lists each provider's spend today and this month, for the project or all projects (AI-280's totals); MCP `get_spend` returns the same split as `byProvider` (AI-288). At 80% of a daily or monthly cap, and when paid tasks stop at a cap (naming the ticket whose paid task was refused), a notice goes to the Needs-you email, once per cap and window and at most 10 a day; with email off it goes to the logs. A notice whose email fails is retried on the next spend event in its window.

**How it works:** the API reads totals from the spend ledger, which records paid model spend, by project, provider, day and month, and compares them with the caps in force. The web panel and MCP `get_spend` show those totals; a spend event that crosses 80% or a cap sends the notice.

**How to use:** sidebar **Insights** → **Metrics** (once called Dashboards) for one project or under All projects; set caps in [project settings](spend-caps.md).
