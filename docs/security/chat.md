# Threat model: Claude chat (interactive steps)

Chat turns with Claude from the control plane (AI-423, ADR-0171). Risk: [R-AI-423](risks/R-AI-423.md). PRs that change this area update this file. Built: the `ChatModel` port (`packages/contracts/src/ports/chat-model.ts`), the Claude API adapter (`apps/api/src/claude-chat.ts`), the spend-gated `ChatService` (`apps/api/src/chat-service.ts`). No route or screen calls it yet: the brief chat is AI-421.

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
