# Chat with Andy Intelligence

A Chat button opens a right-side drawer about the item the page shows: a ticket or epic, an agent task, a milestone, or the project (AI-645, ADR-0234). Each item keeps its own conversation, resumed on open.

**How it works:** each turn is one model call through the chat gateway on the `chat` step, so routing picks the model. Every turn the server reads the item again and sends its context as untrusted data: fields, why it needs Andy and the next step, its newest 20 events, its latest agent task's report and outcome, its PR's state. It can also look things up mid-turn (AI-648) through the MCP's `status`, `get_run`, `ticket_history`, `list_needs_me`, `board` and `milestone_map`, run as Andy: at most 8 calls and 40,000 characters a turn, fewer when spend is short. Conversations are stored per item (`projects/{id}/chats/{anchor}`). Replies only: the chat changes nothing, its reads included (actions: AI-646).

| What                    | How                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------- |
| Anchor chip             | Names the item; its × switches to the project's conversation                            |
| **Start over**          | Deletes this item's conversation                                                        |
| Caps (per conversation) | 20 messages, 200,000 characters, $5; then the turn is refused (409) naming the cap      |
| Off or failed           | The drawer says why; nothing is stored but the turn's spend                             |
| Access                  | Owner only; an unreadable project or an item outside it reads as not found, history too |

**How to use:** click **Chat** beside New in the sidebar (on a phone, in the header's menu), type, press Enter.

**API and MCP:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/chat` with anchor `project`, `ticket:<KEY>`, `run:<id>` or `milestone:<id>`. MCP `chat` (returns the whole reply; the web's conversation), `chat_history`, `chat_reset`. Code: `apps/web/src/components/ChatDrawer.tsx`, `apps/api/src/chat-item-service.ts`, `apps/api/src/chat-read-tools.ts`.
