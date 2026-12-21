---
title: The brief step drafts the brief in a chat with Claude, stored on the project, with a per-conversation spend cap
status: "superseded by 0343 (brief chat removed, AI-960); was accepted, amended by 0198"
date: 2026-12-01
amends: 0167 (the draft can come from a chat turn as well as the agent task), 0171 (first caller; an output tool on the port)
---

# 0174 — Brief chat

AI-421: Chat with Claude to draft the brief (epic AI-420). Andy asked for the onboarding questions to stay, and for faster, iterative rounds, on 2026-12-01.

## Context and Problem Statement

ADR-0171 built the chat gateway: one paid, spend-gated Claude API turn with web fetch on hosts the caller passes. The brief step still drafts with the `draft-brief` agent task (ADR-0167), 5 to 30 minutes a round. Andy wants rounds in seconds, with the draft's questions answered in place.

## Decision Outcome

| Topic        | Decision                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turn         | `POST /api/projects/:id/brief/chat` with Andy's message; the reply streams back as server-sent events (`text`, `fetch`, then one `result`). One `brief-chat` run through `ChatService` (ADR-0171). Owner only. MCP `brief_chat` runs the same turn and returns it whole; `brief_chat_reset` and `DELETE …/brief/chat` start over.                                                                                                  |
| Draft        | Claude replies in a few lines, then calls the `propose_draft` tool with the whole draft (answers, questions, research only when it changed). Nothing runs the tool: the API checks its input against the draft-brief schema and stores it as the project's `briefDraft` (run id = the chat run), where Use this draft and the brief PR read it.                                                                                    |
| Conversation | Stored on the project (`briefChat`): Andy's messages, Claude's replies, pages fetched, spend. The model sees the history plus, before the newest message, the hosts it may fetch and the current draft (escaped, untrusted). Cleared when the brief PR opens, or by start over (the draft stays).                                                                                                                                  |
| Hosts        | ADR-0167's rule over Andy's own messages only, with quoted questions (`Q:` lines, model text) dropped first (AI-419). Never from replies or the draft. Discovery isn't read per turn (a code-host read each round); Andy pastes its links if he wants them read.                                                                                                                                                                   |
| Caps         | Per conversation: 20 messages from Andy, 200,000 characters, $5 (settled, or a turn's worst case when usage is unknown); then start over. Per turn: 12,000 output tokens, 5 fetches, plus the gateway's caps. A failed turn stores nothing but its spend (a first turn's too). A turn writes only while the conversation is the one it started from, so a reply that lands after a start-over or a proposed brief is dropped.      |
| Fallback     | Chat off (provider switch, no key, no gateway) or a failed turn: the step says why and offers the agent draft. The agent task is unchanged.                                                                                                                                                                                                                                                                                        |
| Request time | Cloud Run's request timeout goes from 60 s to 240 s, so a streamed turn (up to 180 s) finishes. Every request still ends at 60 s, in the app (`REQUEST_TIMEOUT_MS`); only an MCP `brief_chat` call that sends a message gets longer (200 s), and a streamed turn's stream ends at the turn's 180 s deadline. A separate Cloud Run service for chat was considered and left out: a second service, deploy and domain for one route. |

### Consequences

- Good: a round in seconds; the questions stay and are answered in place; the agent's and the chat's drafts share one store, so the form and the PR don't care which drafted it.
- Bad: the chat can't read the repo; the agent task stays for that. Each round re-sends the conversation (the system prompt is cached).
- Bad: a longer request timeout raises the most one stuck request can bill; bounded by the turn's own 180 s deadline.
- Risk: R-AI-421.
