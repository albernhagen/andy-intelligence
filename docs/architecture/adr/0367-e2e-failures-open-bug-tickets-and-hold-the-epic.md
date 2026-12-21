---
title: A failed e2e run opens bug tickets in the epic and holds it open until a run passes
status: proposed (accepted when Andy merges AI-858's PR)
date: 2026-12-20
amends: 0164 (epic stage follows its tickets), 0352 (integrator)
---

# 0367 — A failed e2e run opens bug tickets in the epic and holds it open until a run passes

AI-858. The integrator (ADR-0352) runs an epic's e2e command once its last ticket merges and posts the verdict as a comment. A failure changed nothing: the epic stayed Done and nobody was asked to fix it.

## Decision Outcome

- **The result groups failures by cause.** `IntegrateOutput.failures`: at most 10 entries, each the failing tests (at most 20 names), the cause in one line and the log lines. The control plane also merges entries whose cause reads the same (case, spacing and a trailing period ignored). A fail with no entries is one entry naming the command.
- **The epic stores its last verdict.** New ticket field `e2e` (epics only, optional, null or absent on older documents): `{ verdict: "pass" | "fail", runId, at }`. Only the system writes it: the REST patch and `TicketService` edits leave it out. `not_run` leaves it as it was.
- **A fail opens bug tickets.** One `bug` ticket per cause, inside the epic, titled "E2E fails: <tests>", with the cause, the log lines in a fenced block and a link to the run (`/p/<project>/runs/<runId>`); assignee agent, in Backlog. An open child with the same title and cause line is reused, so a repeat failure opens no duplicate; a replayed report of a run already recorded opens nothing, even once its tickets are Done. The verdict is recorded after the tickets open. The new children move the epic back to In progress.
- **A fail holds the epic.** While `e2e.verdict` is `fail`, an epic whose tickets are all Done waits in Ready for review ("Waiting for your check") instead of closing itself, and moving it to Done is refused with a link to the failing run. The owner can force that move once all its tickets are Done (logged as forced), so an epic whose e2e can no longer run (no command, builds off) is not stuck. When the bug tickets merge, the sync's move into Waiting for your check starts the integrator again (ADR-0352's trigger).
- **A pass closes it.** A pass stores the verdict and moves an epic waiting in Ready for review to Done, whether the wait was the failed run or the owner's check (the ticket's criterion: when the suite passes, the epic is done).
- A failure to apply the verdict fails the run with its reason (the run report's usual path), so the epic is flagged Needs-you.

## Consequences

- One optional ticket field; no index. Older epics read as never run.
- The first failure still finds the epic Done if it had no check: the integrator starts after the sync's move. The bug tickets reopen it at once.
- Bug tickets start in Backlog; they build when refine or Andy readies them. Each opens only from a failed run, at most 10 per run.
- Agent text in a bug ticket is untrusted data, as in every ticket; the build agent reads it as such (R-AI-858).
