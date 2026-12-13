---
title: Each step Andy starts in the web app runs inline or as its agent task, set per project in routing (global holds the defaults), inline by default
status: superseded by 0289
date: 2026-12-05
---

# 0207 — Inline or agent per step

AI-531. Andy, 2026-12-05: "Everything in the UI should be configurable to be inline or agent. Only true async dev work is forced to agents, the rest is an option." Until now a step ran inline (one chat turn, ADR-0171, ADR-0174) whenever chat was on, and fell back to its agent task only when chat was off.

## Decision Outcome

| Topic          | Decision                                                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Steps          | `UiStep`: `brief` (brief chat or draft-brief task), `plan` (plan chat or plan-project task), `ideate` (ideate chat or ideate task), `refine` (a ticket's Refine by hand: refine chat or refine task).                                |
| Always agent   | Build, fix, review, verify, sync, scout, milestone review and auto-refine: async work nobody waits on. Not offered.                                                                                                                  |
| Inline only    | The milestone interview: it has no agent form.                                                                                                                                                                                       |
| Stored         | `modes` on the routing config (`Record<UiStep, "inline" \| "agent">`), per project; global holds the defaults (ADR-0175). Unset reads as inline, so stored configs parse. A REST save that leaves `modes` out keeps the stored ones. |
| How agent runs | `chatRouteFor` reads a step set to `agent` as chat off, with a reason naming the setting. Every caller already falls back to the step's agent task when chat is off, so no caller changes and web and MCP agree.                     |
| Edited         | Project settings → Models → Inline or agent (web first); Settings → Models for the defaults; MCP `set_step_mode`, `get_routing` returns `modes`. Saved and logged like every routing change, revertible.                             |
| Shown          | Where a chat would be, the step says it runs as an agent task and links to the setting.                                                                                                                                              |

### Consequences

- Good: one switch per step, one gate (`chatRouteFor`), no second code path per surface.
- Good: inline still needs chat on; a step set to inline with chat off falls back to its task as before, saying why.
- Bad: lives on routing rather than project settings, so it shares routing's save, log and conflict check; the Models page grows one section.
- Follow-up: epic breakdown joins `UiStep` once its direct drafts land (AI-527, ADR-0205).
