---
title: Agent tasks at once up to 8, with a global cap that follows quota
status: accepted, amended by 0434, 0603, 0740
date: 2026-12-10
amends: 0079 (dial 1 to 4, global cap 4, 5 PRs waiting)
---

# 0248 — Agent tasks at once up to 8, global cap follows quota

AI-722: Andy asked why a project can run at most 4 agent tasks at once. ADR-0079 picked 4 for the dial and for the global cap as a first cut under ADR-0028 (anything that scales needs a cap); no measured limit set it. Raising only the dial would change nothing, because the global cap was also 4.

## Decision Outcome

| Control                                 | Was | Now                                                                       |
| --------------------------------------- | --- | ------------------------------------------------------------------------- |
| Dial (`runsAtOnce`, `RUNS_AT_ONCE_MAX`) | 1-4 | 1-8, default 2                                                            |
| Global cap, every start (`globalCap`)   | 4   | 8 while quota reads `ok`; 4 while `unknown`; 1 at `warn`; none at `pause` |
| Agent PRs waiting per project           | 5   | 10, above the highest dial, since runs in flight count as PRs to come     |

- **The real limit is the subscription's quota.** Builds, refines, plans, syncs and fixes all spend it. Above 4 tasks at once the platform needs a fresh reading (under 6 hours, ADR-0079) showing room; with none it stays at the old 4, so a higher dial can't spend quota nobody has measured. The warn (70%) and pause (80%) levels stop new starts as before.
- **GitHub's API limit doesn't scale with tasks.** Each task runs in Actions on its repo's own token; the Dec 6 outage came from the control plane's reads (inbox polling, AI-573/AI-707), not from tasks in flight.
- One rule, `globalCap` (`packages/domain/src/dispatch-caps.ts`): the build, sync and fix dispatchers ask it with their quota level, and `RunService.start` asks it for every start (refines, reviews and starts by hand too) from the project's subscriptions (`globalCapFor`). A by-hand start at warn still gets the old 4, as before. The level comes from the starting project's routing: a pay-per-use provider reads `ok` (as in `dispatchQuotaLevel`), so a project on paid routes alone gets 8 without a quota reading and relies on the spend gate (ADR-0028, `docs/security/spend.md`) to bound its cost. A run's end walks other projects up to the freeing project's cap; that is only a hint, since each woken project's own check applies its cap. The Settings description names these limits beside the dial.

### Consequences

- Good: Andy can run 8 tasks at once when the subscription has room; the cap tightens itself when quota is unknown or high.
- Bad: tasks already in flight when quota crosses warn still finish, so 8 in flight can overshoot the warn level further than 4 did. The pause level (80%) leaves 20% for that.
- Managed projects get the same caps: dispatch runs in the control plane for every project.
