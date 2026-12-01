---
title: Config proposals also come from repeated causes on agent tasks, by fixed rules and no model call
status: proposed
date: 2026-12-01
amends: 0097 (a second source for config proposals)
---

# 0186 — Config proposals from agent tasks

AI-459: Config proposals learn from failed, reworked and costly agent tasks. Andy picked it on 2026-12-01 from a comparison with Devin, Factory, Cursor and Copilot.

## Context and Problem Statement

ADR-0097 proposes an `AGENTS.md` rule only when a review finding kind repeats on 3+ PRs. Agent tasks (runs) also show repeated trouble: timeouts, rejected results, CI red on the first try, failed review checks, rework, high cost. Task records hold status, metrics and cost; transcripts are not stored (an ARCHITECTURE non-goal), and summaries and error text are untrusted or free-form.

## Decision Outcome

| Topic         | Decision                                                                                                                                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sweep         | The same sweep (route, MCP tool, Inbox link, now "Check for lessons") reads both sources. No new entry point.                                                                                                                                                               |
| Tasks read    | The project's agent tasks that ended in the last 30 days, at most 200, one query. Chat turns (`*-chat` steps) are direct model calls, not agent tasks, and never count.                                                                                                     |
| Causes        | Fixed list: `timed-out`, `result-rejected`, `ci-red-first-try`, `review-blocked`, `reworked`, `cost-above-norm`. From status, metrics and cost. Error text only picks `timed-out` or `result-rejected`; any other failure (no credential, an outage) has no cause.          |
| Cost norm     | The median cost of read tasks with the same step and ticket size, from 5 priced tasks; a task at 3 times it is `cost-above-norm`. Ticket key and size: at most 100 ticket reads.                                                                                            |
| Rule          | A cause on 3+ tasks of one step yields one pending change: entity `agent_config`, target `AGENTS.md`, `diff.source: "agent_tasks"`, kind `<step>-<cause>`, the tasks (ticket keys), and a fixed rule text per cause. A finding proposal's `source` reads `review_findings`. |
| No model call | Causes and rule text are fixed in code, so the cap on model calls per sweep is 0. No untrusted text reaches a proposal.                                                                                                                                                     |
| Duplicates    | As ADR-0097: one pending change per project, file and kind; after Andy decides, only tasks that ended later count. One decision lookup per repeated kind; the cap (80) is above steps × causes, so no kind waits.                                                           |
| Shared caps   | 5 new per source per sweep; 10 pending per project, with the two sources' proposals written in turn so neither takes every slot.                                                                                                                                            |
| Never applied | Unchanged: no code path applies a change; accepting records agreement only.                                                                                                                                                                                                 |

### Consequences

- Schema changes are additive: `source` defaults on stored finding proposals; `tasksRead` defaults on the sweep result.
- Not covered: tickets a verify task sent back (not on the task record; needs ticket events), and a model-written rule (can come later behind the same `diff`).
- "3 or more agent tasks" counts tasks, so a ticket's retries each count.
