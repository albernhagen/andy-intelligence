---
title: The plan step plans milestones in a chat with Claude over the merged brief, stored as the project's proposal
status: "superseded by 0344 (plan chat removed, AI-961); was accepted; amended by 0195 (an answer to the plan's last required question runs a redraft turn)"
date: 2026-12-01
amends: 0171 (second caller; a second chat step), 0174 (the stored-conversation turn is shared)
---

# 0179 — Plan chat

AI-432: Chat with Claude to plan the project's milestones (epic AI-420). Andy's rule, 2026-12-01: an LLM step he drives from the web and reviews right away calls Claude directly; GitHub Actions agent tasks are for building and for automatic async work.

## Context and Problem Statement

The plan step starts a `plan-project` agent task: a few minutes on Actions before Andy sees milestones, and a change means sending the plan back and waiting again. ADR-0171 built the chat gateway and ADR-0174 the brief chat's pattern: a conversation stored on the project, a streamed route, an output tool, the agent task as fallback.

## Decision Outcome

| Topic        | Decision                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turn         | `POST /api/projects/:id/plan/chat` with Andy's message (none on the first round: "Plan the milestones from the brief."); the reply streams as server-sent events (`text`, then one `result`). One `plan-chat` run through `ChatService`. Owner only (`decide_plan`). MCP `plan_chat` runs the same turn and returns it whole; `plan_chat_reset` and `DELETE …/plan/chat` start over.                       |
| Brief        | The control plane reads `docs/product/brief.md` from the default branch each turn (two code-host reads) and sends it before Andy's newest message as untrusted data, escaped, cut at 60,000 characters. No brief there: the turn fails with why, before any call. Claude gets no web fetch and no repo access.                                                                                             |
| Plan         | Claude replies in a few lines, then calls the `propose_plan` tool with the whole plan. Nothing runs the tool: its input is checked (the plan schema, every milestone with its case) and stored as the project's proposal (`projectPlan`, status `proposed`), replacing one that waits or was rejected. Approve, park and the Needs-you inbox read it as before. No Needs-you email: Andy is on the screen. |
| Conversation | Stored on the project (`planChat`, the brief chat's shape). The model sees the history plus, before the newest message, the brief and the current proposal. A decision on the plan (approve or reject) ends it; start over keeps the plan. Refused once the plan is being approved or approved.                                                                                                            |
| Caps         | Per conversation: 20 messages from Andy (8,000 characters each), 100,000 characters, $5; then start over. Per turn: 8,000 output tokens, no fetches, plus the gateway's caps. A failed turn stores nothing but its spend. A turn writes only while the conversation is the one it started from and the plan is undecided.                                                                                  |
| Web          | Plan step: one button, Plan with Claude, with an optional note; the reply streams and the path moves to Approve when the plan lands. Approve step: Ask Claude for changes updates the milestones in place; it replaces Send back with a note while chat is on.                                                                                                                                             |
| Fallback     | Chat off or a failed turn: the step says why and offers the plan agent, unchanged.                                                                                                                                                                                                                                                                                                                         |
| Shared code  | `storedChatTurn` (`apps/api/src/stored-chat.ts`) runs a stored conversation's turn for both chats; `streamChatTurn` answers it as server-sent events.                                                                                                                                                                                                                                                      |

### Consequences

- Good: milestones in seconds and changed in place; the chat's and the agent's plans share one store, so approval doesn't care which planned it.
- Bad: the chat plans from the brief alone; the agent task stays for a plan that must read the repo.
- Bad: the brief's text goes to the Claude API each turn (it is in a repo that may be public, and Andy wrote it).
- Risk: R-AI-432.
