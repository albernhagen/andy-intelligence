---
title: Ideate shapes an idea into an epic in a chat with Claude over the merged brief; nothing is created until Andy records it
status: superseded by 0336 (Shape an idea removed, AI-779); was accepted
date: 2026-12-01
amends: 0050 (a third way to an ideate result), 0171 (a third chat step)
---

# 0180 — Ideate chat

AI-433: Chat with Claude to turn an idea into an epic (epic AI-420). Andy's rule, 2026-12-01: an LLM step he drives from the web and reviews right away calls Claude directly; GitHub Actions agent tasks are for building and for automatic async work.

## Context and Problem Statement

The board's Ideate form starts an `ideate` agent task (ADR-0050): a few minutes on Actions, then an epic and a spec draft PR exist whether or not Andy likes them, and a change means another task. ADR-0171 built the chat gateway; ADR-0174 and ADR-0179 the stored-conversation pattern.

## Decision Outcome

| Topic        | Decision                                                                                                                                                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turn         | `POST /api/projects/:id/ideate/chat` with Andy's message (the first is the idea); the reply streams as server-sent events (`text`, then one `result`). One `ideate-chat` run through `ChatService`. Owner only (`start_run`, as ideate). MCP `ideate_chat` runs the same turn and returns it whole.                                |
| Brief        | As the plan chat: read from the default branch each turn, sent before Andy's newest message as untrusted data, escaped, cut at 60,000 characters. No brief there: the turn fails with why, before any call. No web fetch, no repo access.                                                                                          |
| Proposal     | Claude replies in a few lines, then calls the `propose_epic` tool with the whole proposal: summary, epic and spec draft (an ideate result's `epic` outcome). Nothing runs the tool: its input is checked and stored on the project as a draft (`ideateDraft`) with the idea. A draft creates nothing.                              |
| Question     | An idea that contradicts the brief gets a question in the reply and no tool call; Andy answers in the next message. The agent task's `question` outcome (a ticket in Needs-you) isn't used: Andy is on the screen.                                                                                                                 |
| Record       | `POST …/ideate/chat/record` (MCP `ideate_chat_record`) runs the draft through the same check and effects as a submitted ideate result: the epic in Ideas, the spec draft PR, the cap of 10 ideas an hour, a refusal if the spec file exists. Then the conversation and the draft are deleted. One recording at a time per project. |
| Conversation | Stored on the project (`ideateChat`, the brief chat's shape), one per project. The model sees the history plus, before the newest message, the brief and the current proposal. Start over (`DELETE …/ideate/chat`, MCP `ideate_chat_reset`) deletes the conversation and the draft.                                                |
| Caps         | Per conversation: 20 messages from Andy (4,000 characters each), 100,000 characters, $5; then start over. Per turn: 8,000 output tokens, no fetches, plus the gateway's caps. A failed turn stores nothing but its spend. A turn writes only while the conversation is the one it started from.                                    |
| Web          | Board → Ideate: with chat on, the form is the chat: the idea, the streamed reply, the proposed epic (criteria, candidate tickets and the spec folded away), Ask Claude for changes, Record epic, Start over.                                                                                                                       |
| Fallback     | Chat off: the agent form, saying why. A failed turn says why; "Use an agent task instead" switches to the agent form, unchanged.                                                                                                                                                                                                   |

### Consequences

- Good: an epic's shape in seconds, changed in place, and nothing lands in Ideas or the repo until Andy says so.
- Bad: the chat can't read the repo; an idea that depends on the code still wants the agent task, and what only the code settles goes under the spec's Open questions.
- Bad: one ideate conversation per project at a time.
- Risk: R-AI-433.
