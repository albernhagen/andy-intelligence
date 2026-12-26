---
title: Project priority orders who gets a freed agent task slot
status: proposed (accepted when merged)
date: 2026-12-26
amends: 0079 (longest wait first across projects, AI-91), 0248 (the cap across projects)
---

# 0603 — Project priority orders who gets a freed agent task slot

AI-1061. When every agent task slot across projects is taken, a freed slot went to the project that had waited longest (AI-91). No project ranked above another, so a busy project could take slots from the one Andy cares about most.

## Decision Outcome

Each project has a priority, `dispatchPriority`: `high`, `normal` (the default, and what a project stored before the field reads as) or `low`. Andy sets it in Settings, Limits, or with MCP `set_setting`. One rule, `slotOrder` in `packages/domain/src/dispatch-order.ts`, orders projects for both wake paths (`wakeAfterRunEnd` and `BuildDispatcher.wakeGlobalCapWaiters`):

1. Projects idle on a cap across projects (`global_cap` or `quota_warn`) for more than 30 minutes (`MAX_SLOT_WAIT_MS`), longest wait first. This is the starvation bound: a low priority delays a project, never stops it.
2. The other projects idle on such a cap: high, then normal, then low; longest wait first inside one priority. A start resets the wait (`lastDispatch.at`), so projects of one priority take turns.
3. Every other project, by priority, then least recent decision first.

The project whose run ended still goes last. A project at its own cap starts nothing when offered the slot, and the walk goes on to the next project. Caps, quota levels and spend caps are unchanged; the order inside a project is unchanged.

The wait bound is a constant, not a setting: one new setting is enough, and 30 minutes is about one build.

### Consequences

- Good: Andy can put the project he cares about first without pausing the others.
- Bad: a low-priority project with Ready work can wait up to 30 minutes for a slot while higher ones keep taking them.
- Managed projects get the same order: dispatch runs in the control plane for every project.
