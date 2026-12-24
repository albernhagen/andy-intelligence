# Threat model: Claude chat (interactive steps)

Chat turns with Claude from the control plane (AI-423, ADR-0171). Risk: [R-AI-423](risks/R-AI-423.md). PRs that change this area update this file. Chat runs only on the Claude API: the subscription route (Claude Code CLI) was removed by ADR-0273 (Remove unused agent tools and providers). Built: the `ChatModel` port (`packages/contracts/src/ports/chat-model.ts`), the Claude API adapter (`apps/api/src/claude-chat.ts`), the spend-gated `ChatService` (`apps/api/src/chat-service.ts`). Callers include the refine chat (AI-436, ADR-0187; risk [R-AI-436](risks/R-AI-436.md)), `apps/api/src/refine-chat-service.ts`. All run their turn through `apps/api/src/stored-chat.ts`. The chat steps (the ideate chat, milestone interview and plan chat were removed by AI-779, AI-959 and AI-961): [`chat-steps.md`](chat-steps.md).

## Credentials

| What           | Grants                                               | Where                                                                                           |
| -------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Claude API key | Spend up to the Anthropic workspace limit, any model | Secret Manager `claude-api-key`; runtime SA `secretAccessor` on that secret only; read per turn |

Never in the repo, a request, a log, a prompt or the UI. Missing or blank: the turn is `off`, nothing is sent. Unreadable: `error` (fail closed).

## Outbound requests

- **One API:** the Anthropic SDK's Messages API (`api.anthropic.com`), streamed. Caller input: the model id (from routing, never the request), a fixed system prompt, the conversation, and the fetch hosts.
- **Caps (ADR-0028):** one chat turn in flight per project (a second is refused, `run_limit`; re-checked after the run is created, so of two racing turns only the older proceeds); output ≤ 16,000 tokens across the turn; ≤ 60 messages and 400,000 characters in; one 180 s deadline; no retries (`maxRetries: 0`); ≤ 5 page fetches of ≤ 20,000 tokens each; ≤ 8 read tool calls and 40,000 characters of their output (AI-648), never in the same turn as fetches.
- **Web fetch:** Anthropic's server tool with `allowed_domains` = the caller's hosts (ADR-0167 rule: public DNS names, no IPs, ports or internal suffixes, checked again by `chatRequestRefusal`). The API also fetches only URLs present in the conversation. Our network never fetches a page. Hosts come from Andy's own text, never from model output (AI-421).
- **Spend:** every turn is a run reserved in the ledger before the call; output cap and fetches are sized to the reservation; usage settles it; unknown usage keeps it in full, and a failure that proves nothing was billed (nothing sent, a 4xx rejection other than 408/409 before any output) releases it. No price (any model outside `CLAUDE_API_PRICES`) refuses the turn.
- **Untrusted output:** reply text and fetched pages are data. Only text, fetch URLs and usage leave the adapter. Logs carry model, status, stop reason and usage only: never the key, messages, reply or error bodies (tested).

## Ask for changes (AI-742)

- **Entry points:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/ask`, `POST /api/projects/:id/ask/proposals/:proposalId`; MCP `ask_for_changes`, `ask_for_changes_settle`, `ask_for_changes_reset`. Owner only (`edit_sections`). Ask ≤ 8,000 characters.
- **Input to the model:** both pages' section text, escaped, as untrusted data. No hosts: no fetching.
- **Output tool:** `propose_edits` is never run; its input is checked and stored only for editable sections, each through the section edit service (source `chat`); with a docs PR open, that commits it to the PR branch at once. Proposal-list writes run one at a time per project. Risk: [R-AI-742](risks/R-AI-742.md).
- **Stored:** the conversation and up to 40 proposals on the project, capped (20 asks, 200,000 characters, $5).

## Chat with Andy Intelligence (AI-645)

- **Entry points:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/chat` (the anchor in the query or body); MCP `chat`, `chat_history`, `chat_reset`. Owner only (`chat`). Message ≤ 8,000 characters.
- **Anchor:** `project`, `ticket:<KEY>`, `run:<id>` or `milestone:<id>`, checked by its schema and looked up inside the named project only (a run or milestone of another project is 404, as a project the caller can't read is).
- **Input to the model:** the anchor's context pack, read again each turn: fields, the Needs-you reason and advice, the newest 20 events, the latest agent task's report, outcome and error, the PR's state; each field cut at 6,000 characters, all escaped into `<context>` as untrusted data, plus the chat's proposals and how each ended. No hosts; on a failed task, its stored log (below). Risk: [R-AI-645](risks/R-AI-645.md).
- **Read tools (AI-648):** seven MCP read handlers the server runs inside the turn, as the caller, behind the MCP project-access wrapper (`apps/api/src/chat-read-tools.ts`); alerts are read without starting bumps. `run_log` (AI-1176) reads an agent task's log from GitHub through the App connection, after the access check and only for a task that ran there; it returns at most 200 lines and 20,000 characters. Caps above; the reservation covers the worst case. Output is untrusted data; logs carry tool names only. Risk: [R-AI-648](risks/R-AI-648.md).
- **Stored:** one conversation per anchor, `projects/{id}/chats/{anchor}` (server-only), capped (20 messages, 200,000 characters, $5), with its newest 40 proposals.
- **Proposed actions (AI-646):** `propose_actions` is never run. A proposal must name a tool that opted in (`chatAction`; the catalog refuses merge, promote, rollback, spend, routing, secret, pause, cancel, archive and settings tools), with args its own schema accepts, naming only the chat's project (`create_ticket`: or AI; `answer_question`: its question's project, read from the store); else stored as dropped. ≤ 5 a turn, args ≤ 4,000 characters, `ifUpdatedAt` the server's. Entry points: `POST …/chat/proposals/:proposalId`, MCP `chat_confirm`, owner only. Confirm runs the tool's MCP handler with its project-access check, as the caller; refused as stale when the anchor or the ticket or question it acts on changed; claimed first, so it runs once. Risk: [R-AI-646](risks/R-AI-646.md).
- **Failed task log (AI-647):** when the anchor's agent task failed on the code host, the first turn reads the end of its log through the GitHub App: one page of the workflow run's jobs, then the first failed job's log file (streamed, the end kept, at most 40,000 characters; the existing 20 MB byte cap and 20 s timeout). The text is stored on the conversation (`taskLog`, never returned by the API or MCP) and reused, so a conversation reads a good log once; a failed read is stored as no log and read again on a later turn at most once every 5 minutes. Its last 200 lines (each cut at 500 characters) go into `<context>` as untrusted data, like the report. Injected log text can at most steer a proposal (AI-646), which runs only when Andy confirms its shown tool and args. The repo and run id come from the stored run (`executor`), never the request. Risk: [R-AI-647](risks/R-AI-647.md).
- **Deep link (AI-647):** a Needs-you email or digest link carries `?chat=1`; the page opens the drawer on its item with the starter offered. Nothing sends until Andy clicks, so a crafted link can't spend.

## All stored chats

The brief chat (AI-421) was removed by AI-960 (ADR-0343): the brief is written on the Product page.

- **Request time:** Cloud Run's request timeout is 240 s (was 60 s) so a 180 s turn can finish. The app ends every request at 60 s (504), except an MCP chat call that sends a message (`refine_chat`, `ask_for_changes`, `chat`): 200 s after auth and the body limit. A streamed turn answers at once; its stream ends at the turn's 180 s deadline. A timed-out handler isn't cancelled, only its response.
- **Late writes:** each stored conversation has a random `rev`; a turn writes only while it is unchanged, so a reply after a start-over is dropped (check then write, not a transaction).
