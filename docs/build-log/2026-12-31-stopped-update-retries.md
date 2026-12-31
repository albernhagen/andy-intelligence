# 2026-12-31: stopped fixes and updates from main try again once main is fixed (AI-1529)

A fix task or update from main that stopped on failing tests now gets its one retry when a later merge to main changes one of those test files (ADR-0765). Before, medi's PRs stayed stuck after the tests that stopped them were fixed on main. Andy can also start an update from main on a `sync_stopped` ticket.
