---
title: Every platform failure gets a fix - automatic for every ticket task step, and Andy's Have the platform fix it for the rest
status: proposed
date: 2026-12-19
amends: 0237 (which steps file a platform fix; what a flagged platform failure offers)
---

# 0323 — Every platform failure gets a fix

AI-952. Andy, 2026-12-19: "When we get a platform problem in the inbox, how do I fix that? There's no good action I can take to actually get it resolved."

## Context and Problem Statement

ADR-0237 files a platform fix only for a failed cloud **build**. A platform failure on any other task (an update from main, a fix task, a refine), past the daily cap of 3, on a fix ticket itself, or on a local task lands in Needs-you under "Platform problems" with one action, "Open the task log". A restart repeats the failure and Andy can't change the platform from the log, so the row is a dead end. Live case: AI-741's update from main, its push refused.

## Decision Outcome

1. **Automatic for every ticket task step.** A platform failure (`Run.failure.platform`) on a `refine`, `build`, `sync` (update from main) or `fix` task files or reuses the fix as ADR-0237 does, with the same signature reuse and caps. The ticket keeps its stage (only In progress goes back to Ready), is `blockedBy` the fix and leaves Needs-you. When the fix is Done, a ticket whose last task was a refine or a build starts that task again; an update from main or a fix task runs again on its own trigger (the next move of main, the next red check). Reported blockers (ADR-0241) still group on builds only.
2. **Andy's Have the platform fix it.** Any ticket still flagged for a platform failure gets this as its primary action (web: `POST /api/projects/{projectId}/tickets/{ticketId}/platform-fix`; MCP `fix_platform`). It files or reuses the fix for the stored failure and starts its build, holding the ticket on it. It is Andy's own start, so the daily cap doesn't apply (ADR-0191), and a fix ticket's own failure may file one, since he chose it. A ticket not flagged for a platform failure is refused (`not_acceptable`, 409). The task log stays a secondary link.

### Consequences

- Good: no platform row is a dead end; most never reach Needs-you.
- Bad: more automatic fix builds in project AI (still 3 per project per 24 hours); Andy's button has no cap, bounded by his clicks.
