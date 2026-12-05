---
title: Epic breakdowns draft directly on Claude when chat is on; the plan-epic agent task is the fallback
status: proposed
date: 2026-12-05
amends: 0155 (who drafts), 0171 (a sixth chat step, whose run carries a ticket)
---

# 0205 — Direct epic drafts

AI-527 (epic AI-420: Interactive Claude in the web app). Andy, 2026-12-05: sending a breakdown back left him stuck with nothing to do. Every draft was a `plan-epic` agent task on GitHub Actions (10 to 40 minutes), and after a send-back the panel only offered **Draft tickets again**. His rule (2026-12-01): a step he drives from the web calls Claude directly.

## Decision Outcome

| Topic    | Decision                                                                                                                                                                                                                                                                                                                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Path     | `POST /api/projects/:id/tickets/:ticketId/breakdown/draft`: with chat on (ADR-0171 routing and credential), one `epic-chat` turn through `ChatService`; the reply streams as server-sent events and the checked draft is stored as the waiting one before the stream ends. Chat off: the plan-epic task starts, and the result says why.                                                             |
| Who      | The panel's **Draft tickets**, **Redraft with answers/questions** and **Send back** (it redrafts at once), the redraft after the last required answer, MCP `start_epic_breakdown` (waits for the result) and `reject_epic_breakdown` (redrafts after recording the note). One service: `EpicDraftService`.                                                                                           |
| Context  | The control plane sends the same `<epic-data>` as the task (epic, milestone and case, children's titles, send-back note, answers), plus the draft under review (`lastDraft`) and the merged brief (cut at 40,000 characters), escaped and untrusted. No repo or web access: the turn edits the last draft, keeping its touches; a first draft may leave touches empty (refine reads the repo later). |
| Output   | `propose_tickets`, never run; its input passes `EpicBreakdownProposal` and is stored as Andy (the one who asked), with question ids from the chat run, through the same `storeProposal` as a task's result. A failing or cut-off draft stores nothing and says why.                                                                                                                                  |
| Run      | The turn's run carries the epic (`ticketId`), unlike other chat steps, so the epic panel sees it in flight (progress from any tab, MCP or an answer) and its cost rolls up. One draft per epic in flight (task or turn); one chat turn per project.                                                                                                                                                  |
| Progress | The panel shows "Claude is drafting this epic's tickets", the time so far and the streamed reply; the new draft replaces the old in place. A failure shows its reason with **Try again**.                                                                                                                                                                                                            |
| Caps     | None of its own (ADR-0191: Andy starts each); 16,000 output tokens per turn and the gateway's spend caps. REST and MCP answers and the two MCP draft tools get the chat request deadline.                                                                                                                                                                                                            |

## Consequences

- Drafts take about a minute instead of 10 to 40, and send-back is one step.
- A direct first draft can't read the repo; its touches are coarser than a task's until refine.
- `platform/procedures/plan-epic.md` still drives the fallback task and hand drafts; the turn's prompt (`epic-chat.ts`) restates its rules for one turn.
