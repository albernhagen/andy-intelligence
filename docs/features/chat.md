# Chat with Andy Intelligence

A Chat button opens a right-side drawer about the item the page shows: a ticket or epic, an agent task, a milestone, or the project (AI-645, ADR-0234). Each item keeps its own conversation, resumed on open.

**How it works:** each turn is one model call through the chat gateway on the `chat` step, so routing picks the model. Every turn the server reads the item again and sends its context as untrusted data: fields, why it needs Andy and the next step, its newest 20 events, its latest agent task's report and outcome, its PR's state. It can also look things up mid-turn (AI-648) through the MCP's `status`, `get_run`, `run_log` (the end of any task's log, AI-1176), `ticket_history`, `list_needs_me`, `board` and `milestone_map`, run as Andy: at most 8 calls and 40,000 characters a turn, fewer when spend is short. When that task failed, the first turn also reads the end of its log from GitHub and keeps it on the conversation: its last 200 lines go into every turn's context. A good log is never read again (Start over reads it anew); a failed read is tried again on a later turn at most once every 5 minutes (AI-647). Conversations are stored per item (`projects/{id}/chats/{anchor}`). The chat changes nothing itself, its reads included: it can propose actions Andy confirms (below).

| What                    | How                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------- |
| Anchor chip             | Names the item; its × switches to the project's conversation                            |
| **Start over**          | Deletes this item's conversation                                                        |
| Caps (per conversation) | 20 messages, 200,000 characters, $5; then the turn is refused (409) naming the cap      |
| Off or failed           | The drawer says why; nothing is stored but the turn's spend                             |
| Access                  | Owner only; an unreadable project or an item outside it reads as not found, history too |

## Proposed actions (AI-646)

The model can propose up to 5 actions a turn, each a card: what it changes, its reason, and the exact tool and args. Nothing runs until **Confirm**, which runs that MCP tool's own handler as Andy and stores the result for the next turn; **Dismiss** records his no. Offered tools opt in with `chatAction: true`: `build`, `refine`, `edit_ticket`, `move_ticket`, `comment_ticket`, `answer_question`, `create_ticket` (in this project, or AI). Args the tool's schema rejects are kept as "Not offered" with the reason. If the item, or the ticket or question the action changes, changed since the proposal, Confirm is refused as stale: ask again. A confirm whose result was never saved shows as running; after 10 minutes, Confirm or Dismiss closes it as failed, and you check the item before asking again.

**How to use:** click **Chat** beside New in the sidebar (on a phone, in the header's menu), type, press Enter.

**Chat about this (AI-647):** every Needs-you card in the inbox, a ticket's or epic's "Why it needs you" box and an agent task's page have a **Chat about this** button (on a milestone's page, the header's **Chat** opens on the milestone). It opens the drawer on that item with one starter, **Explain this and suggest a fix**: clicking it sends it; opening sends nothing. Links in Needs-you emails and the daily digest end in `?chat=1`, which opens the drawer on the linked item the same way.

**API and MCP:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/chat` with anchor `project`, `ticket:<KEY>`, `run:<id>` or `milestone:<id>`. MCP `chat` (returns the whole reply; the web's conversation), `chat_history`, `chat_reset`. Confirm or Dismiss: `POST …/chat/proposals/:proposalId`, MCP `chat_confirm`. Code: `ChatDrawer.tsx`, `chat-item-service.ts`, `chat-actions.ts`, `chat-read-tools.ts`.
