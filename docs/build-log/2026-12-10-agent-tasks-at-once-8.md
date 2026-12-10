# 2026-12-10 — Agent tasks at once up to 8 (AI-722: Raise the agent tasks at once cap)

The per-project dial now goes to 8 and the cap across projects to 8 (ADR-0248: Agent tasks at once up to 8, with a global cap that follows quota). Automatic starts reach 8 only while a fresh subscription quota reading shows room; with no reading they stay at the old 4, at warn 1, at pause none. The PR-waiting cap rose from 5 to 10 so it can't hold a dial of 8. Settings and MCP `set_runs_at_once` explain the limits.
