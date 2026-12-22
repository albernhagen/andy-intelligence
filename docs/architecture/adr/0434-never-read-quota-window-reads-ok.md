---
title: A quota window that has never reported doesn't hold the global cap at 4
status: proposed (accepted when merged)
date: 2026-12-22
amends: 0248 (global cap 4 while quota reads unknown)
---

# 0434 — A never-read quota window doesn't hold the global cap at 4

AI-1123. On Dec 22 the 5-hour Claude window had never had a reading, so quota read `unknown` and the cap on agent tasks across projects stayed at 4 (ADR-0248), though the weekly window read 24% and Andy had set AI's dial to 6.

Why the 5-hour window never reports: Claude Code (2.1.42) puts a used share in its rate-limit event only when it warns. It checks the 5-hour window first and warns once the server says a threshold was crossed, or at 90% used with 72% of the window gone. Until then the event names the weekly window or none. So while the weekly window reports, a 5-hour window that never has has not warned.

## Decision Outcome

For dispatch (`dispatchLevel` in `packages/domain/src/quota.ts`, used by build dispatch through `subscriptionLevel` and by the fix and sync dispatchers), a subscription reads `ok` when at least one window has a fresh reading at `ok` and every other window has never had a reading at all. Everything else is unchanged:

- A stale (over 6 hours, ADR-0079) or discarded (AI-74) reading still reads `unknown`, so the cap is 4.
- A fresh reading at warn or pause keeps that level (1 task, or none).
- The quota panel and MCP `get_quota` still show the never-read window as unknown: only dispatch reads it as room.

### Consequences

- Good: the global cap reaches 8 and project dials above 4 apply while the subscription has room.
- Bad: this loosens the fail-closed rule "never assume headroom" for one case: a window that has never reported can't be told from one whose reading was lost. Up to 8 tasks run with the 5-hour window unmeasured. When it nears its limit, the event names it with a used share, the window gets a real reading, and warn (70%) drops to 1 task, pause (80%) to none. If tasks hit the limit first, they fail with the usage limit and wait for the window to reset before retrying (AI-869, ADR-0326).
