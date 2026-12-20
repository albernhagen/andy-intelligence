---
title: Remove Shape an idea (the ideate form, chat, agent task and MCP tools)
status: accepted
date: 2026-12-20
supersedes: 0180 (ideate chat)
amends: 0050 (no ideate result any more), 0171 (one chat step fewer)
---

# 0336 — Remove Shape an idea

AI-779, epic AI-764 (Simplify the product around steering). Shape an idea turned free text into an epic in Ideas and a spec draft PR, by a chat on the board or an `ideate` agent task. Plan this change (AI-774, ADR-0311) is now the one steering path: an edit to Product or Architecture becomes milestones, epics and tickets through one approval, and the New button (AI-916) is the one manual way in. Two ways to shape the same idea were one too many.

## Decision Outcome

- **The board's Shape an idea button and form go**, with its chat and agent-task fallback.
- **The routes and tools go.** `POST …/ideate`, `POST …/ideate/agent-task`, `GET`/`POST`/`DELETE …/ideate/chat`, `POST …/ideate/chat/record`; MCP `ideate`, `start_ideate`, `ideate_chat`, `ideate_chat_reset`, `ideate_chat_record`. The `ideate` procedure, its schema and its executor profile entry are removed.
- **Stored data still reads.** `ideate` and `ideate-chat` stay in `RunStep` as retired steps (`RETIRED_STEPS`), so old runs and routing configs parse and Models leaves them out. A project that still stores `ideateChat` or `ideateDraft` loads with the fields dropped. A run's `idea` field stays for old ideate runs.

## Consequences

- One chat step, one project agent task, five MCP tools and their tests fewer; the chat trust boundary loses `propose_epic`.
- Ideas still land in Ideas through New; larger changes go through Plan this change.
- `IDEATE_LIMITS` stays only to cap the milestone interview's epics until AI-959 removes that interview.
