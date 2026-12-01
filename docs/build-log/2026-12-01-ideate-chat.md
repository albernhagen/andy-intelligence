# 2026-12-01: Ideate chat (AI-433)

**What this PR builds (ADR-0180):** with chat on, the board's Ideate form is a chat. Andy types the idea; Claude reads the brief from the default branch and hands back an epic and its spec draft through a `propose_epic` tool, stored as a draft. He asks for changes in place and clicks Record epic; only then are the epic and the spec draft PR created, by the same code as a submitted ideate result. MCP `ideate_chat`, `ideate_chat_record` and `ideate_chat_reset` reach the same conversation. Chat off or a failed turn offers the ideate agent task, unchanged.

**Choice:** an idea that contradicts the brief gets Claude's question in the reply, answered in the next message, not a ticket in Needs-you: Andy is on the screen.

**Needs Andy:** nothing new. The ideate chat turns on with the brief chat (runbook `claude-chat.md`).
