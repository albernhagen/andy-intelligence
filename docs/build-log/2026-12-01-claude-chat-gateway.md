# 2026-12-01: Claude chat gateway (AI-423)

**Decision (Andy, 2026-12-01):** steps that are conversations, starting with drafting the brief, call Claude directly from the web app instead of queuing a 5-30 minute agent task. Default model Opus 5.5 (he first picked Sonnet 5.5, then changed it). Epic AI-420: Interactive Claude in the web app.

**What this PR builds (ADR-0171):** the `ChatModel` port and fake, the Claude API adapter (streamed, Anthropic-run web fetch on given hosts), the spend-gated `ChatService` (a run per turn), prices for the two chat models, the `brief-chat` step (strong tier), and the secret plus IAM in Terraform. No screen uses it yet: AI-421: Chat with Claude to draft the brief.

**Needs Andy:** runbook `claude-chat.md` (apply `infra/control-plane`: 2 to add; workspace limit; key; Claude API provider on). Until then chat is off and costs nothing.
