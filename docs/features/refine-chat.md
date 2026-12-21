# Refine chat

Refine a ticket in a conversation with Claude on its panel, a round in seconds (AI-436, ADR-0187). The control plane calls the Claude API; no agent task runs. Claude reads the ticket, the brief, the architecture overview and the repo's file names (it can't open files) and proposes type, size, risk, confidence, scope and acceptance criteria, plus what it would have to guess. Nothing changes on the ticket until Andy applies.

**How it works:** the control plane calls the Claude API with the ticket, the brief, the architecture overview and the repo's file names, and streams the reply to the ticket panel. No agent task runs, and the ticket changes only when Andy applies.

**How to use:** open a backlog ticket, in Ideas or Up next (ADR-0233; not an epic, no open question); its panel has **Refine with Claude**. The New dialog's ticket ([new.md](new.md)) opens the same chat. With chat on (runbook [`claude-chat.md`](../runbooks/claude-chat.md)):

1. **Refine with Claude** (a note first is optional). The reply streams in.
2. Read **Proposal so far**. "(now L)" marks a value of yours it would replace.
3. **What Claude would have to guess**: each answer box starts with Claude's recommendation (AI-911). Change only what you disagree with, clear a box to leave that gap open, or ask for changes; **Send answers**. Under each box, **Why Claude recommends it** shows the context and options.
4. **Apply to the ticket** writes the fields. Once nothing is left to ask, the panel says the ticket hasn't changed yet and Apply becomes the main button (AI-950); Claude asks every decision as a gap, never only in its reply. Gaps still open are asked on the ticket or recorded as assumptions, by refine's rule (ADR-0075). With nothing open and the Ready checklist met, the ticket moves to Ready. If the ticket was edited after the proposal was made, apply is refused: send one more message, then apply.
5. **Start over** drops the conversation and the proposal.

One refine chat per project at a time; another ticket's panel names it and can discard it. Caps: 12 messages, $3 a chat. Chat off or a failed turn: the panel says why and offers **Start refine task instead**. Auto-refine stays an agent task. Over MCP: `refine_chat` (read, or send a message; a read's `recommendedReply` is the pre-filled answers as one message), `refine_chat_apply`, `refine_chat_reset`.
