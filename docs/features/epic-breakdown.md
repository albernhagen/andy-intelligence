# Epic breakdown

Claude drafts one top-level epic's child tickets in an approved milestone: title, type, size, acceptance criteria, touches, blockers. The draft is a proposal Andy approves or sends back with a note. Approved, the tickets land under the epic in Ideas, or with **Send to Up next** (ADR-0194) in Up next. Up to 30 tickets per draft; a bigger epic gets a **Split** list. No cap on drafts (ADR-0191).

**Direct (AI-527, ADR-0205):** with chat on, every draft is one Claude turn, about a minute: the panel shows **Claude is drafting this epic's tickets**, the time so far and the reply as it streams, then the new draft in place. **Send back** redrafts at once with the note and the last draft. A failure says why, with **Try again**. Chat off: a `plan-epic` agent task drafts (10 to 40 minutes) and the panel says why.

**Questions (AI-481, ADR-0191):** up to 10 open decisions, each **Required** or **Optional**, asked on the epic (Needs-you). The draft uses each recommendation. Answering the last required one redrafts with every answer. A draft that asked nothing offers **Redraft with questions** (AI-517).

**Questions on their tickets (AI-526):** each shows once, answerable in place, on the drafted ticket it names, or under **Whole epic**; the top shows answered of total and a jump list. The inbox and MCP `list_needs_me` (`questionTickets`) say which drafted ticket each changes.

**How to use:** a top-level epic's panel, **Breakdown** box: **Draft tickets** (or a **Can't draft yet** reason), then the questions, the draft, **Send to Up next**, **Approve: create N tickets** and **Send back** (note required). The inbox lists waiting drafts under **Epic breakdowns**. MCP: `start_epic_breakdown` (direct: returns the new draft), `reject_epic_breakdown` (sends back and redrafts), `approve_epic_breakdown`, `submit_epic_breakdown` (a hand draft, `plan-epic.md`); `list_needs_me` lists `epicBreakdowns`. REST: `POST /api/projects/<id>/tickets/<ticketId>/breakdown/draft` (server-sent events), `…/breakdown/decision`, `GET /api/epic-breakdowns/waiting`.
