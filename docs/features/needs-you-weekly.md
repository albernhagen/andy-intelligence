# Weekly Needs-you report

Per project, the Needs-you rows raised in the last 7 days, grouped by cause, each counted as **settled by Autopilot**, **would be settled** (an Autopilot rule covers it, but the switch is off, the daily cap was hit or no pass reached it yet) or **needs Andy**; this week's total beside last week's, and "Autopilot is off" beside a project whose switch is off (AI-864). It measures whether Needs-you falls week over week and how much Autopilot's rules would take.

A row is a flag raised on a ticket, or its reason replaced while it stays up, read from the ticket's history. Autopilot's rules today: a move-to-Done flag (Verifying stuck, moved there by hand, post-deploy checks without a verdict) and a refine or build task that failed through no fault of the platform. A row Autopilot acted on that Andy undid, or whose restarted task failed again, needs Andy. Config proposals, breakdowns and PRs only Andy merges (a `merge_hold` flag, listed under To merge in the inbox, AI-872) are not counted. One report reads at most the 100 most recently changed tickets of the last 14 days; past that it says "Partial" and drops the comparison with last week, since the oldest rows are the ones left out.

**How it works:** the domain rule in `packages/domain/src/needs-you-weekly.ts` reads recent ticket history and counts each flag by how it was settled. The daily digest and MCP `digest` call it on each read; nothing is stored.

**How to use:** the daily digest email carries it on Mondays (Mountain time) under "Needs-you this week", one entry per project with rows this week or last; MCP `digest` returns the same counts every call as `needsYouWeek` and at the end of its text.
