# Quota capture

Tasks report 5-hour and weekly usage; header gauge per window, "unknown" if stale or missing; persistent banner at warn and at pause: some projects held, or, once every project that can start work is at its own level, blocking all work (each project's routing sets the levels, 70% and 80% by default; the header shows the lowest among projects that can start work); unknown is said once, in the gauge, also when the read fails (AI-328). A fresh pause reading stops dispatch; warn allows one task (ADR-0079, ADR-0100); unknown doesn't. **Clear quota idle** discards a doubted reading (AI-74). Claude reads the same status over MCP with `get_quota` (AI-286). On a phone (AI-176) the header shows the fullest window ("Quota 72%") and a **Pause**/**Resume** button for the project in scope: one tap pauses or resumes dispatch.

**How it works:** agent tasks report their 5-hour and weekly usage. Dispatch checks the latest reading before it starts a task, and the web header and MCP `get_quota` show the same status.

**How to use:** the header gauge, or MCP `get_quota` and `clear_quota_idle`. Rules: `docs/runbooks/quota.md`
