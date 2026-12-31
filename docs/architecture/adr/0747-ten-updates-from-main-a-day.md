---
title: A PR gets up to 10 updates from main a day, and a commit's first platform failure isn't counted
status: proposed
date: 2026-12-31
amends: 0083 (the daily limit per PR, 3 to 10, and what counts toward it)
---

# 0747 — A PR gets up to 10 updates from main a day, and a commit's first platform failure isn't counted

AI-1499. An update from main is the agent task that merges `main` into a PR that conflicts with it. ADR-0083 gave a PR at most 3 in 24 hours. On 2026-12-31, with about 20 merges in a day, two MEDI PRs that were green and waiting for Andy used up all 3 and sat in conflict with no button to press. A third PR used 2 of its 3 on pushes the platform itself got refused.

The limit of 10 and the rule for platform failures were chosen by the project's coordinating Claude session, not by Andy. Andy can change either.

## Decision Outcome

- **10 updates from main per PR in any 24 hours** (`MAX_SYNC_RUNS_PER_PR_PER_DAY`).
- **A commit's first platform failure doesn't count.** A platform failure is a failed task whose recorded cause is the platform's fault, not the PR's (ADR-0236). Each PR head commit gets one left out; a second on the same commit counts, so repeats still hit the limit.
- An update that stopped because the executor's own check run broke (ADR-0674) still counts: it isn't recorded as a failed task, and already gets only one more try per commit.
- Unchanged: the cap on agent tasks across projects, the quota stop, pause, builds off, and asking Andy when a PR reaches the limit two days running.

### Consequences

- Good: a busy day no longer leaves a ready PR in conflict until the next day.
- Bad: one update costs about $0.25 to $0.30 of subscription use at API rates, so a PR's worst day rises from about $1 to about $3, billed to nobody. Platform failures left out add to that, at most one per commit.
- Bad: a PR reaches "two days running" later, so Andy hears about a PR that `main` keeps outrunning after more updates.
- Bad: the ticket of a failed update waits on the platform's fix, but the update dispatcher doesn't read that wait. A PR still in review can be tried again at once, so a platform bug that fails every update now stops after 11 tries on one commit, up from 3.
- Managed projects get it with no change: the control plane runs these tasks for every project.
