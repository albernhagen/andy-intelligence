# Threat model: Claude chat (interactive steps)

Chat turns with Claude from the control plane (AI-423, ADR-0171). Risk: [R-AI-423](risks/R-AI-423.md). PRs that change this area update this file. Built: the `ChatModel` port (`packages/contracts/src/ports/chat-model.ts`), the Claude API adapter (`apps/api/src/claude-chat.ts`), the spend-gated `ChatService` (`apps/api/src/chat-service.ts`). Callers: the brief chat (AI-421, ADR-0174; risk [R-AI-421](risks/R-AI-421.md)), `apps/api/src/brief-chat-service.ts`; the plan chat (AI-432, ADR-0179; risk [R-AI-432](risks/R-AI-432.md)), `apps/api/src/plan-chat-service.ts`; the ideate chat (AI-433, ADR-0180; risk [R-AI-433](risks/R-AI-433.md)), `apps/api/src/ideate-chat-service.ts`; the milestone interview (AI-434, ADR-0181; risk [R-AI-434](risks/R-AI-434.md)), `apps/api/src/milestone-interview-service.ts`; the refine chat (AI-436, ADR-0187; risk [R-AI-436](risks/R-AI-436.md)), `apps/api/src/refine-chat-service.ts`. All run their turn through `apps/api/src/stored-chat.ts`. The plan chat, the ideate chat, the milestone interview and the refine chat: [`chat-steps.md`](chat-steps.md).

## Credentials

| What                               | Grants                                                  | Where                                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude API key                     | Spend up to the Anthropic workspace limit, any model    | Secret Manager `claude-api-key`; runtime SA `secretAccessor` on that secret only; read per turn                                            |
| Claude subscription token (AI-461) | Model calls on Andy's plan, within its limits; no spend | Secret Manager `claude-subscription-token`; same grant and read; handed only to the Claude Code CLI's environment                          |
| OpenRouter key (AI-650)            | Spend up to the OpenRouter account's limit, any model   | Secret Manager `openrouter-api-key` (the model gateway's); runtime SA `secretAccessor` on that secret only, granted by Andy; read per turn |

Never in the repo, a request, a log, a prompt or the UI. Missing or blank: the turn is `off`, nothing is sent. Unreadable: `error` (fail closed).

## Outbound requests

- **One API:** the Anthropic SDK's Messages API (`api.anthropic.com`), streamed. Caller input: the model id (from routing, never the request), a fixed system prompt, the conversation, and the fetch hosts.
- **Caps (ADR-0028):** one chat turn in flight per project (a second is refused, `run_limit`; re-checked after the run is created, so of two racing turns only the older proceeds); output ≤ 16,000 tokens; ≤ 60 messages and 400,000 characters in; one 180 s deadline; no retries (`maxRetries: 0`); ≤ 5 page fetches of ≤ 20,000 tokens each.
- **Web fetch:** Anthropic's server tool with `allowed_domains` = the caller's hosts (ADR-0167 rule: public DNS names, no IPs, ports or internal suffixes, checked again by `chatRequestRefusal`). The API also fetches only URLs present in the conversation. Our network never fetches a page. Hosts come from Andy's own text, never from model output (AI-421).
- **Spend:** every turn is a run reserved in the ledger before the call; output cap and fetches are sized to the reservation; usage settles it; unknown usage keeps it in full, and a failure that proves nothing was billed (nothing sent, a 4xx rejection other than 408/409 before any output) releases it. No price (any model outside `CLAUDE_API_PRICES`) refuses the turn.
- **Untrusted output:** reply text and fetched pages are data. Only text, fetch URLs and usage leave the adapter. Logs carry model, status, stop reason and usage only: never the key, messages, reply or error bodies (tested).

## OpenRouter route (AI-650)

Risk: [R-AI-650](risks/R-AI-650.md). `apps/api/src/openrouter-chat.ts`, used when a chat step's tier lists an OpenRouter route first (or as the fallback) and the model catalog prices its model.

- **One API:** OpenRouter's chat completions (`openrouter.ai/api/v1/chat/completions`), streamed, `redirect: "error"`. Caller input: the model id (from routing, never the request), the fixed system prompt, the conversation and the output tool. OpenRouter forwards it to the model's own provider.
- **No web pages:** no fetch tool; the service sends no hosts and reserves no fetches on this route.
- **Caps:** the same turn caps as above; the stream is cut at 4 MiB; no retries.
- **Spend:** as the Claude API route, priced from the model catalog (`withClaudeApiPrices` prices `direct` OpenRouter routes only, so agent tasks on OpenRouter stay unpriced). An unpriced model is skipped by `chatRouteFor` and refused by the gate. Cached tokens come off the input count so they aren't charged twice.
- **Untrusted output:** each stream event is schema-checked; only reply text, the output tool's arguments (parsed JSON, else null) and usage leave the adapter. Error bodies are never read or logged (tested).
- **Fallback:** a first route with no adapter or no key passes the turn to the next before any run; once a paid run starts it is the turn's result (a second paid call could bill twice).

## Subscription route (AI-461)

Opt-in: the Claude Code CLI with no tools, falling back to this API route. Its own file: [`chat-subscription.md`](chat-subscription.md).

## Brief chat (AI-421)

- **Entry points:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/brief/chat`; MCP `brief_chat`, `brief_chat_reset`. Owner only (`submit_brief`), behind the allow-list. Body ≤ 60,000 characters.
- **Hosts:** from Andy's stored and new messages only, `Q:` lines dropped (`briefChatHosts`), never from replies or the draft.
- **Output tool:** `propose_draft` is never run; its input is untrusted, checked with the draft-brief schema, and stored as the project's draft. A failing input keeps the old draft.
- **Stored:** the conversation on the project, capped (20 messages from Andy, 200,000 characters, $5), cleared when the brief PR opens. Replies are shown as text (escaped; only http(s) links become links).
- **Errors:** a refusal known before the call is plain HTTP (409); once the stream is open, only our own error messages are sent; anything else is logged and sent as "the chat turn broke".
- **Request time:** Cloud Run's request timeout is 240 s (was 60 s) so a 180 s turn can finish. The app ends every request at 60 s (504), except an MCP chat call that sends a message (`brief_chat`, `plan_chat`, `ideate_chat`, `milestone_interview`, `refine_chat`): 200 s after auth and the body limit. A streamed turn answers at once; its stream ends at the turn's 180 s deadline. A timed-out handler isn't cancelled, only its response.
- **Late writes:** each stored conversation has a random `rev`; a turn writes only while it is unchanged, so a reply after a start-over or a proposed brief is dropped (check then write, not a transaction).
