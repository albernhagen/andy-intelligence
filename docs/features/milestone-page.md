# Milestone page

Each milestone has its own page and URL, `/p/<project>/m/<milestone id>` (milestones have no readable key, so the id; AI-405). It shows the name, outcome, status pick (Not reviewed, Approved, Parked), progress and open-ticket counts, the case and effort, then every epic in the milestone: Done ones included, child epics nested, each with state, progress and a link to its panel (the key and title), its outcome on its own line (at most two lines; hover for all of it). While an epic's breakdown is drafting or waits for approval, its state says **Drafting tickets** or **Breakdown waits for your approval** in place of its stage (AI-538; the roadmap shows the waiting one too). From the page Andy can:

- reorder epics (drag, or Move up and Move down): the epic's place among this milestone's epics, the roadmap's order;
- move an epic to another milestone, or to none;
- open **Breakdown**, the epic panel's breakdown box with its **Draft tickets** button (AI-383, AI-438);
- add a **New epic**, created already in this milestone;
- run its **Interview with Claude** while it is approved and not done (below);
- open an epic's **Tickets (N)** to list its tickets as [ticket rows](ticket-rows.md) (AI-637);
- once it is done, see where its review lands: the next weekly architecture, design and product reviews name it and cover what it shipped, with findings on the [Reviews page](reviews-page.md) (AI-770, ADR-0271);
- see what waits on him here: questions, flagged tickets, PRs waiting for his merge and drafted tickets, one row per ticket (an epic's drafted tickets and its questions together), each linking to its panel, where it is settled.

An unknown id, or another project's, shows "Page not found."

**How to use:** open a milestone from its roadmap row (the arrow beside it), the milestone chip on an epic's panel or the board's epic groups, or the arrow on a milestone group in Ideas. Over MCP: `roadmap` reads it; `set_milestone_status`, `edit_milestone`; New epic is `create_ticket` (type `epic`) then `set_epic_milestone`; `reorder_ticket` moves a top-level epic among its milestone's epics, whatever their stages.

## Interview with Claude (AI-434, AI-452; ADR-0181, ADR-0182)

With chat on (runbook [`claude-chat.md`](../runbooks/claude-chat.md)), an approved milestone's page has **Interview with Claude**.

1. **Start the interview** (notes first are optional). Claude reads the brief, this milestone and the other milestones' names; it can't read the repo.
2. Each round shows Claude's reply, the **proposal so far**: first the milestone's **What**, **Why** and **How** (AI-637), then the draft notes and spec folded away, then each epic (title, outcome, Done when folded) with its tickets as [ticket rows](ticket-rows.md); and **Claude's questions** (AI-485, ADR-0196): up to 10 decisions, each **Required** or **Optional**, with context, options and what each does, and **Claude's pick**, which the proposal already uses. Click an option or type your own answer: it is saved at once. Answering the last required one (or the last one, if none is required) redrafts the proposal with every answer (10 to 90 seconds). A draft shows in Needs-you under **Milestone drafts** and counts in the header: with its open questions, or "Draft ready" once none are left (AI-546), until accepted. With **Auto-plan** on, a current approved milestone with no epics gets this draft started on its own (AI-546, ADR-0209). Add a note any time to ask for changes; your saved answers go with it.
3. **Accept** (shown once the proposal has epics) creates each epic on this milestone and its stories under it, with their Done-when lines and sizes, then sends each story on (AI-639): **Ready** when it meets the Ready checklist, so auto-build takes it, else **Up next**, so auto-refine readies it; stores the spec on the milestone (the page's **Spec** section); then removes the interview. The click returns at once and the tickets are created in the background (AI-893, ADR-0300): the panel counts them as they land and you can leave the page. Once only. If it stops part way, the panel says how far it got: **Accept again** creates the rest, none twice.
4. **Start over** deletes the conversation and the proposal; tickets already created stay.

**Next step (AI-453):** the roadmap row and this page show one line that leads here. Approved with no epics: start the interview. Approved with epics (chat on, no interview under way): **Refine**, the same interview, which asks questions and proposes only the missing epics and stories (AI-517). Interview under way, a proposal waiting, or an accept that stopped: reopen it. Another milestone's interview under way: which one. Chat off: why, a link to model routing, and the other way (add an epic, then Breakdown). MCP `roadmap` returns the same step as each milestone's `nextStep`.

The proposal is a draft: nothing is created until you accept, and nothing builds after. An accept that can't run (no epics yet, milestone no longer approved, a ticket fails its check) says why and keeps the draft. One interview per project at a time; another milestone's page links to the one under way. Caps: 20 messages, $5 an interview. Chat off: the section says why and links to model routing. Over MCP: `milestone_interview` (read, or send a message), `milestone_interview_answer` (answer question N), `milestone_interview_reset`, `milestone_interview_accept`; `list_needs_me` lists drafts with open questions as `milestoneInterviews`.
