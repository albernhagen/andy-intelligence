# Threat model: Claude chat (interactive steps)

Chat turns with Claude from the control plane (AI-423, ADR-0171). Risk: [R-AI-423](risks/R-AI-423.md). PRs that change this area update this file. Built: the `ChatModel` port (`packages/contracts/src/ports/chat-model.ts`), the Claude API adapter (`apps/api/src/claude-chat.ts`), the spend-gated `ChatService` (`apps/api/src/chat-service.ts`). Callers: the brief chat (AI-421, ADR-0174; risk [R-AI-421](risks/R-AI-421.md)), `apps/api/src/brief-chat-service.ts`; the plan chat (AI-432, ADR-0179; risk [R-AI-432](risks/R-AI-432.md)), `apps/api/src/plan-chat-service.ts`; the ideate chat (AI-433, ADR-0180; risk [R-AI-433](risks/R-AI-433.md)), `apps/api/src/ideate-chat-service.ts`. All run their turn through `apps/api/src/stored-chat.ts`.

## Credentials

| What           | Grants                                               | Where                                                                                           |
| -------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Claude API key | Spend up to the Anthropic workspace limit, any model | Secret Manager `claude-api-key`; runtime SA `secretAccessor` on that secret only; read per turn |

Never in the repo, a request, a log, a prompt or the UI. Missing or blank: the turn is `off`, nothing is sent. Unreadable: `error` (fail closed).

## Outbound requests

- **One API:** the Anthropic SDK's Messages API (`api.anthropic.com`), streamed. Caller input: the model id (from routing, never the request), a fixed system prompt, the conversation, and the fetch hosts.
- **Caps (ADR-0028):** one chat turn in flight per project (a second is refused, `run_limit`; re-checked after the run is created, so of two racing turns only the older proceeds); output ≤ 16,000 tokens; ≤ 60 messages and 400,000 characters in; one 180 s deadline; no retries (`maxRetries: 0`); ≤ 5 page fetches of ≤ 20,000 tokens each.
- **Web fetch:** Anthropic's server tool with `allowed_domains` = the caller's hosts (ADR-0167 rule: public DNS names, no IPs, ports or internal suffixes, checked again by `chatRequestRefusal`). The API also fetches only URLs present in the conversation. Our network never fetches a page. Hosts must come from Andy's own text, never from model output (AI-421 owns that).
- **Spend:** every turn is a run reserved in the ledger before the call; output cap and fetches are sized to the reservation; usage settles it; unknown usage keeps it in full, and a failure that proves nothing was billed (nothing sent, a 4xx rejection other than 408/409 before any output) releases it. No price (any model outside `CLAUDE_API_PRICES`) refuses the turn.
- **Untrusted output:** reply text and fetched pages are data. Only text, fetch URLs and usage leave the adapter. Logs carry model, status, stop reason and usage only: never the key, messages, reply or error bodies (tested).

## Brief chat (AI-421)

- **Entry points:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/brief/chat`; MCP `brief_chat`, `brief_chat_reset`. Owner only (`submit_brief`), behind the allow-list. Body ≤ 60,000 characters.
- **Hosts:** from Andy's stored and new messages only, `Q:` lines dropped (`briefChatHosts`), never from replies or the draft.
- **Output tool:** `propose_draft` is never run; its input is untrusted, checked with the draft-brief schema, and stored as the project's draft. A failing input keeps the old draft.
- **Stored:** the conversation on the project, capped (20 messages from Andy, 200,000 characters, $5), cleared when the brief PR opens. Replies are shown as text (React escapes them; only http(s) links become links).
- **Errors:** a refusal known before the call is plain HTTP (409); after the stream opens, only our own error messages are sent, anything else is logged and sent as "the chat turn broke".
- **Request time:** Cloud Run's request timeout is 240 s (was 60 s) so a 180 s turn can finish. The app ends every request at 60 s (504), except an MCP `brief_chat` call that sends a message, which gets 200 s after auth and the body limit. A streamed turn answers at once and its stream ends at the turn's 180 s deadline. A timed-out handler isn't cancelled, only its response.
- **Late writes:** each stored conversation has a random `rev`; a turn writes only while it is unchanged, so a reply after a start-over or a proposed brief is dropped (check then write, not a transaction).

## Plan chat (AI-432)

- **Entry points:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/plan/chat`; MCP `plan_chat`, `plan_chat_reset`. Owner only (`decide_plan`), behind the allow-list. Message ≤ 8,000 characters.
- **Brief:** read by the control plane from the default branch each turn and sent as escaped, untrusted data, cut at 60,000 characters. The brief's text leaves for the Claude API; nothing else from the repo does.
- **No fetch:** the turn passes no hosts, so the web fetch tool isn't offered.
- **Output tool:** `propose_plan` is never run; its input is untrusted, checked with the plan schema (every milestone with its case), and stored as the project's proposal. A failing input keeps the old plan. Nothing is created until Andy approves.
- **Stored:** the conversation on the project, capped (20 messages from Andy, 100,000 characters, $5), removed when the plan is approved or rejected. Replies and plan text are shown as plain text.
- **Late writes:** as the brief chat's `rev`; also nothing is written once the plan is being approved or approved.
- **Request time:** as the brief chat: an MCP `plan_chat` call that sends a message gets 200 s.

## Ideate chat (AI-433)

As the plan chat, except:

- **Entry points:** `GET`, `POST`, `DELETE /api/projects/:id/ideate/chat`, `POST …/ideate/chat/record`; MCP `ideate_chat`, `ideate_chat_reset`, `ideate_chat_record`. Owner only (`start_run`).
- **Output tool:** `propose_epic`: its input is checked (ideate schema) and stored as a draft that creates nothing.
- **Record:** the draft is recorded as a submitted ideate result is (ADR-0050), one at a time; then conversation and draft are deleted.
