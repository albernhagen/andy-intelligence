# Work across projects

One list of open tickets in a fixed work view (Can pick, New, Mine, Assigned to agents, Blocked or In review; Can pick and New: AI-986) across every project, grouped by project with a count, or for one project. Rows show the card's markers and open the ticket. A Ready-for-review row also shows what its PR waits on and the Needs you badge, read from the same PR waits the Stages view uses; while they load, fail or are not judged, it shows "PR #n · open" (AI-1308), for the first 10 projects that have one (ADR-0191). First 50 projects and 200 tickets; the list says when it stops (AI-198, ADR-0108).

**Needs you is the inbox's** (AI-545): Work shows no Needs-you chip, only a "Needs you: open the inbox" link; an old `?view=needs-me` link shows the default view. "Assigned to agents" counts tickets whose worker is an agent; "Tasks running now" beside it counts tickets with an agent task queued or running (`running` in the response).

**How it works:** the API reads open tickets across the projects the caller can see, up to 50 projects and 200 tickets, and filters them by the chosen view. The web List view and MCP `list_work` read the same response.

**How to use:** Header link Work (the board's List view since AI-775: `/all/board/list`, or `/p/<project>/board/list`; the old Work URLs redirect); pick a chip, Assigned to agents by default. MCP `list_work` with `view` (still accepts `needs-me`) and an optional `project`; its `needsYou` gives the Needs-you tickets, stale and to-pick-a-worker counts (AI-347), and `running` the tasks running now.
