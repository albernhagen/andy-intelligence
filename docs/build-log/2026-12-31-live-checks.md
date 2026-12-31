# 2026-12-31: Live checks (AI-1468)

Tickets that ask what really happened now run as a read-only `live-check` task ([ADR-0733](../architecture/adr/0733-live-checks-run-as-their-own-agent-task.md), [feature](../features/live-checks.md)). Tickets already in Ready before this (such as AI-1442, AI-1443 and AI-1448) carry no mark: send them through Up next once so refine marks them, or set `liveCheck` over MCP. AI-1443 asks for a build to be started, which a live check can't do; it can only read one that ran.
