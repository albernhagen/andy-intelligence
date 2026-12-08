---
title: Chat with Andy Intelligence, a drawer opened on any item, routed like every chat step, that proposes MCP actions Andy confirms
status: proposed (accepted when merged)
date: 2026-12-08
amends: 0171 (a chat step can propose actions; chat routes become provider-neutral), 0207 (UiStep `chat`)
---

# 0234 — Chat with Andy Intelligence

Epic AI-643: Chat with Andy Intelligence from any item. Andy, 2026-12-08, on a MEDI-12 Needs-you row that said "The build task failed" (the cause was the build sandbox: `proxy.golang.org` blocked, `.idea/` read-only): "there isn't really a way to solve this … we need some global chat interface in the UI for me to confer and solve these things". He approved a context-scoped chat, with two changes: it is "Chat with Andy Intelligence", not tied to any model vendor, and its model is chosen and changed through routing like the other steps.

## Context and Problem Statement

Needs-you rows say why and what to do (ADR-0189), but a failure whose cause is outside the ticket (sandbox, workflow, platform) leaves Andy reading logs by hand. Each existing chat (brief, plan, ideate, refine, epic, interview) is tied to one step and one output. There is no place to ask "why did this fail and what now?" about an arbitrary item, and no way for an answer to turn into an action without a separate trip to the right page or MCP tool.

## Considered Options

| Option                                                     | Consequences                                                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| A. A blank global chat page                                | Simple; Andy pastes context in by hand every time; answers can't act.                                                  |
| **B. One drawer, anchored on the item it opens from**      | Starts with the item's context; one conversation per item, resumable; proposes actions through the MCP's own handlers. |
| C. Per-page "explain" buttons with canned one-shot answers | Cheap; no follow-up questions, no actions.                                                                             |

## Decision Outcome

Option B.

| Topic        | Decision                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name         | "Chat with Andy Intelligence" everywhere Andy reads it. No model or vendor name in labels; the run shows the provider and model that answered.                                                                                                                                                                                                                                                                             |
| Routing      | Run step `chat` (tier strong by default) and UI step `chat` (inline by default), per project with global defaults (ADR-0175, ADR-0207). Edited in Project settings → Models and Settings → Models; MCP `set_step_tier`, `set_step_mode`. AI-644.                                                                                                                                                                           |
| Providers    | A turn walks the step tier's routes in order and uses the first whose provider has a chat adapter and is on, the next as fallback (as ADR-0185's two routes). Today: `claude-sub`, `claude-api`; AI-650 adds `openrouter`, for every chat step. An unpriced model is refused (fail closed).                                                                                                                                |
| Agent mode   | A turn runs as a read-only agent task on the anchor project's repo (AI-649), for answers that need code or workflows. Until it lands, agent reads as chat off with the setting named.                                                                                                                                                                                                                                      |
| Anchor       | `project`, `ticket` (epics too), `run`, `milestone`. One conversation per anchor, stored on the project, resumable; Start over clears it. Caps per conversation as the brief chat's (ADR-0174).                                                                                                                                                                                                                            |
| Context      | Built on the server each turn for the anchor: fields, Needs-you reason and advice, recent events, the latest run's report, PR state; a failed run adds at most 200 log lines, read once per conversation (AI-647). All of it is untrusted data in the prompt.                                                                                                                                                              |
| Reads        | Read-only MCP handlers the server runs inside a turn, as Andy, at most 8 calls and 40,000 characters a turn (AI-648). None on the subscription route.                                                                                                                                                                                                                                                                      |
| Actions      | The model can only propose: an output tool nothing runs (as `propose_draft`, ADR-0174). A proposal names an MCP tool that opted in (`chatAction: true`) and args its own schema accepts. Andy's Confirm runs that tool's domain service as Andy, with its access checks and the anchor's `updatedAt` as a staleness check. Never offered: merge, promote, rollback, spend caps, routing, secrets, pause, settings. AI-646. |
| Entry points | A header button on every page (current page's item, else the project) and "Chat about this" on every Needs-you row, the ticket's "Why it needs you" box, runs, epics and milestones; nothing sends until Andy does (AI-645, AI-647).                                                                                                                                                                                       |
| MCP parity   | `chat`, `chat_history`, `chat_reset`, `chat_confirm`, the same stored conversations and the same confirm path.                                                                                                                                                                                                                                                                                                             |
| Spend        | Andy starts every turn, so no new cap beyond the turn's and the conversation's (ADR-0028 as amended Dec 3); the in-turn reads are automatic and capped (ADR-0191).                                                                                                                                                                                                                                                         |

### Consequences

- Good: a Needs-you row becomes "here is why, want me to do X?" with one click; answers and actions come from the same handlers as MCP, so web and MCP agree.
- Good: Andy picks the chat's model like any other step, and can move it off Claude without code once AI-650 lands.
- Bad: a new entry point that feeds logs and PR text to a model; injected text can at most produce a proposal Andy reads before confirming (risk file with AI-646).
- Bad: one more stored conversation kind and one more step on the Models page.
