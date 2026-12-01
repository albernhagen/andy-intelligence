# 2026-12-01: Refine chat (AI-436)

**What this PR builds (ADR-0187):** the ticket panel's Refine with Claude section, `…/tickets/:ticketId/refine-chat` (read, send, start over, apply) and MCP `refine_chat`, `refine_chat_reset`, `refine_chat_apply`. The last ticket of epic AI-420: Interactive Claude in the web app.

**Choices:**

- Apply goes through the refine gate, so questions, assumptions, caps and the move to Ready are refine's own. It writes every proposed field over the ticket's, because Andy read the proposal and applied it; a refine task still fills only empty fields.
- Stored on the project, one refine chat at a time, as the milestone interview is. Another ticket's panel can discard it.
- Claude sees file paths, not contents: a new `CodeHost.listTree`. No split or send-back from chat.
- Chat runs carry no ticket, as every chat step's: a chat's cost shows under the project's spend.

**Needs Andy:** nothing new.
