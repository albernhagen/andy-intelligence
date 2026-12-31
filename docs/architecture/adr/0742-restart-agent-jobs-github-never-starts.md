---
title: An agent job GitHub never starts is cancelled and dispatched again once
status: proposed (accepted when its PR merges)
date: 2026-12-31
amends: 0055 (one check per run, at its deadline)
---

# 0742 — An agent job GitHub never starts is cancelled and dispatched again once

AI-1495. An agent task runs as GitHub Actions jobs: a short `context` job, which marks the task running, then the `agent` job. On 2026-12-31 GitHub left MEDI-739's `agent` job queued for over 50 minutes while later jobs in the repo started. The task read as running, held its file lease and a slot, and refused a restart. ADR-0055 looks at a task only at its deadline, 45 to 105 minutes in.

## Decision Outcome

- **The control plane looks at the job each minute until it starts.** The check rides the watchdog queue and reads the GitHub run's job list: usually one or two reads per task. It stops when the job starts, the task ends or its deadline passes. Each check queues the next, so one more is queued at dispatch for 12 minutes later: if an outage drops a check, that one picks the task up again.
- **Queued for over 10 minutes: the same Run gets a new GitHub run, once.** The Run keeps its id, attempt, slot, file lease and spend reservation, so nothing counts it as a failed attempt. Its time cap starts over. A GitHub run that ended without any job (a broken workflow file) isn't queued: the deadline check records it as failed.
- **The Run lets go of the old job before cancelling it**, in one atomic write. The old job's "cancelled" report would otherwise move the ticket to Ideas, as a cancel by hand does (AI-1262). If GitHub refuses the cancel, each later check tries it again, and so do a cancel of the ticket and the deadline check.
- **A second stuck job ends the Run** with failure cause `not_started` and flags the ticket. No automatic retry: Andy starts it when GitHub works again.
- **A task shows "waiting for a GitHub runner"** from dispatch until a check sees its job started.

Rejected: a new Run for the second try. Caps, retries and the records that name a Run (deployments, reviews, evals) would all need to learn that the first one doesn't count. Also rejected: GitHub's `workflow_job` webhook. It needs a new App event that Andy must accept, and a job that never starts sends nothing.

### Consequences

- Good: a stuck job costs about 11 minutes, not the whole time cap.
- Bad: a task that has just started can read as waiting for up to a minute.
- Bad: both GitHub runs share a concurrency group (the task's id), so the second waits until the first is fully cancelled. If GitHub doesn't finish the cancel, the second counts as stuck and Andy is asked.
