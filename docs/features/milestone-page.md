# Milestone page

Each milestone has its own page and URL, `/p/<project>/m/<milestone id>` (milestones have no readable key, so the id; AI-405). It shows the name, outcome, status pick (Not reviewed, Approved, Parked), progress, the highest [Attention](group-attention.md) among its tickets (AI-1050) and open-ticket counts, the case and effort, then every epic in the milestone: Done ones included, child epics nested, each with state, progress and a link to its panel (the key and title), its outcome on its own line (at most two lines; hover for all of it). While an epic's breakdown is drafting or waits for approval, its state says **Drafting tickets** or **Breakdown waits for your approval** in place of its stage (AI-538; the roadmap shows the waiting one too). From the page Andy can:

- reorder epics (drag, or Move up and Move down): the epic's place among this milestone's epics, the roadmap's order;
- move an epic to another milestone, or to none;
- open **Breakdown**, the epic panel's breakdown box with its **Draft tickets** button (AI-383, AI-438);
- add a **New epic**, created already in this milestone;
- open an epic's **Tickets (N)** to list its tickets as [ticket rows](ticket-rows.md) (AI-637);
- once it is done, see where its review lands: the next weekly architecture, design and product reviews name it and cover what it shipped, with findings on the [Reviews page](reviews-page.md) (AI-770, ADR-0271);
- see what waits on him here: questions, flagged tickets, PRs waiting for his merge and drafted tickets, one row per ticket (an epic's drafted tickets and its questions together), each linking to its panel, where it is settled.

An unknown id, or another project's, shows "Page not found."

**How it works:** the web app reads the milestone and its epics from the API and writes each change (status, order, move, new epic) through the same API calls the MCP tools use.

**How to use:** open a milestone from its roadmap row (the arrow beside it), the milestone chip on an epic's panel or the board's epic groups, or the arrow on a milestone group in Ideas. Over MCP: `roadmap` reads it; `set_milestone_status`, `edit_milestone`; New epic is `create_ticket` (type `epic`) then `set_epic_milestone`; `reorder_ticket` moves a top-level epic among its milestone's epics, whatever their stages.

## Planning its epics

Its [workflow strip](workflow-strip.md) leads the page. An approved milestone with no epics points to **Plan this change** on Product, which proposes milestones, epics and tickets in one approval. The **Interview with Claude** that drafted a milestone's epics was removed (AI-959, ADR-0338); a spec an earlier interview accepted still shows under **Spec**, and its settled answers still reach its epics' breakdowns (AI-576).
