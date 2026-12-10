# 2026-12-10: Largest auto-build size, for the auto-build trial (AI-725)

**Why:** auto-build was off for project AI; its last automatic start was Dec 1. Dec 7 to Dec 10, 75 of 81 merged PRs came from Claude Code threads and 3 from agent builds, while 11 tickets sat in Ready (process review, Dec 10, finding 3).

**Change:** a per-project **Largest auto-build size** (`autoBuildMaxSize`, ADR-0249). Auto-build passes over larger and unsized Ready tickets; their status line says so and the dispatch decision is `size_held`. Web: Settings → Automation; MCP `set_auto_build_size`. Every project, managed ones included, has it. Auto-build itself was not turned on.

**Trial (Andy starts it):** set project AI to Small only, then turn Auto-build on. After a week compare agent-built and thread-built PRs: adversarial review rounds failed, lead time (PR open to merge), and failed agent tasks. Then decide whether to raise the limit to Small and medium.
