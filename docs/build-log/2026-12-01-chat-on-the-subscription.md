# 2026-12-01: Chat on the Claude subscription (AI-461)

**Ask (Andy):** use the Claude subscription for everything built through Andy Intelligence, since he is the only user. Chat steps were the one part paid per use (ADR-0171).

**What was checked:** Anthropic's terms steer hosted services to API keys, but allow signing in to the unmodified Claude Code binary with your own subscription, and document `claude setup-token` for scripts. Plans also include monthly API credits for a linked Console organization ($200 on Andy's plan).

**Decision (Andy):** do both. Link the Console organization so the API key draws from the plan's credits, and add an opt-in route that runs the real `claude -p` on the control plane with his token, falling back to the API key (ADR-0185). He accepted the grey area for a single-user system; risk R-AI-461.

**Left for later:** chat turns on the Mac local runner; feeding the quota gauge from chat turns; a live run on Cloud Run with a real token (built against the real CLI in a session only).
