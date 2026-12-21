# Plan this change

The one step between Andy's edits to Product and Architecture (AI-740) and work (AI-774, ADR-0311). Design: `docs/spikes/AI-765.md`, "Plan this change".

**Draft.** With edits waiting, **Plan this change** opens `/p/<project>/plan` and runs one direct model turn (the chat gateway's planning step, about a minute). It reads the pending edits, the milestones, open epics and tickets, and returns one plan change: milestones to **Add**, **Change** or **Drop**, the new epics under them, the first epic's tickets, and questions (required or optional, each with a recommendation). A small edit can come back as tickets under an existing epic and no milestone; an edit with nothing to build comes back as the docs PR alone. Later epics' tickets are drafted by auto-plan when each epic comes up.

**Decide.** Answer the questions; **Approve plan change** stays off until every required one is answered. **Send back** with a note redrafts from the note, the last draft and the answers. **Discard** drops the plan change and keeps the edits. Editing a section after the draft marks it out of date: approval is refused until it is redrafted.

**Approve** does this, once: sends the edits as the one docs PR, adds (approved), changes or parks the milestones, creates the epics on them and the first epic's tickets, then sends each ticket on: **Ready** when it meets the Ready checklist, else **Up next**. Approving again after a failure resumes where it stopped, reusing a milestone, epic or ticket made just before the failure rather than making it twice. Two approvals at once (two servers): one runs, the other is refused. The page then shows the receipt.

**Approval runs in the background (AI-896, ADR-0300):** with the task queue, **Approve plan change** records the decision and returns at once (REST `202`, `queued: true`; MCP `approve_plan_change` the same). The plan change page and the setup path's plan step show "X of N milestones, epics and tickets created" until the queued callback (`POST /projects/<p>/plan-change/approve-finish`, invoker token only) has done the steps above as the approver, never twice; then the page reloads and runs auto-plan. After 5 minutes with no worker the page offers **Finish approval**, which resumes it. No queue, or a failed queue call: it runs inline. ADR-0300 named the project plan's approval for this; that flow was removed (ADR-0344), so it applies to the plan change.

**Failure.** A failed or cut-off turn is kept with its reason; the page says "Drafting stopped" with **Try again**, and the edits stay. Try again after a failed send-back redraft keeps Andy's note.

**Autopilot** never approves a plan change, at any Autonomy level (the design's rule; it changes the goal).

**Needs-you.** One inbox row per project while a plan change waits for Andy or its drafting stopped, counted under decisions in the header, sidebar and MCP `status`; listed as `planChanges` in MCP `list_needs_me`.

**How it works:** the API stores one plan change per project, drafted by the chat gateway's model turn and kept with its answers until Andy approves, sends it back or discards it. The web page and the MCP tools below read and change that stored record; the steps are detailed above.

**How to use:** on Product or Architecture, with edits waiting, press **Plan this change** (or open `/p/<project>/plan`); over MCP, `plan_this_change` then `read_plan_change`.

**MCP**, owner only: `read_plan_change`, `plan_this_change`, `answer_plan_change` (by 0-based question index), `approve_plan_change`, `send_back_plan_change` (with a note; redrafts), `discard_plan_change`.

**API**, owner only: `GET` and `DELETE /api/projects/{id}/plan-change`, `POST …/plan-change/draft`, `…/answers`, `…/decision`; `GET /api/plan-changes/waiting`.

**Limits:** 5 milestone changes, 8 new epics each, 15 tickets, 5 questions, 16,000 output tokens per turn. No cap on drafts (ADR-0191): each is Andy's action; the gateway's per-turn caps and one chat turn per project at a time apply.
