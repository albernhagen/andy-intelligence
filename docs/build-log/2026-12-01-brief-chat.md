# 2026-12-01: Brief chat (AI-421)

**Decision (Andy, 2026-12-01):** keep every onboarding question, but make the brief faster and iterative, with the UI built for quick Q&A rounds.

**What this PR builds (ADR-0174):** the brief step's notes page becomes a chat with Claude when chat is on. The reply streams in seconds; Claude hands back the whole draft through a `propose_draft` tool, stored as the project's draft, so the questions and Use this draft update in place each round. The conversation is stored on the project with per-conversation caps (20 messages, 200,000 characters, $5). MCP `brief_chat` and `brief_chat_reset` reach the same conversation. Chat off or a failed turn offers the agent draft, unchanged.

**Why the timeout:** Cloud Run cut requests at 60 s; a streamed turn can take up to 180 s, so the service timeout is now 240 s.

**Needs Andy:** apply `infra/control-plane` (1 to change: the timeout) with the AI-423 steps in runbook `claude-chat.md`.
