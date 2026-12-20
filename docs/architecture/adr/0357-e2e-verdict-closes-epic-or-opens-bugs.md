---
title: The integrator's verdict closes the epic or opens its bug tickets
status: proposed
date: 2026-12-20
amends: 0352 (the verdict now acts on the epic), 0164 (Done waits for a passing e2e run)
---

# 0357 — The integrator's verdict closes the epic or opens its bug tickets

AI-858. ADR-0352's integrator runs the e2e command once an epic's tickets have merged, but its verdict was only a comment: the epic was already Done, and a failure needed Andy to file the fixes by hand.

## Decision Outcome

- **Hold.** When the integrator runs for a project (an e2e command, builds on, a repo), the epic-stage sync puts an epic whose counted tickets are all Done in Ready for review ("Waiting for your check") instead of Done. It reads the project only on that move. Already Done stays Done.
- **Verdict stored.** A checked integrate result stores its verdict on the run (`integrateVerdict`: `pass`, `fail`, `not_run`; null for other steps and older runs). No new index: closing reads the epic's integrate runs (`listForTicket`).
- **Pass.** The epic moves to Done as `system`, when it waits only for the run (Ready for review, no `needsCheck`, every counted ticket Done). With `needsCheck` on it keeps waiting for Andy's check.
- **Fail.** The result groups failing tests by cause (`failures`, at most 5 groups). Each group opens one bug ticket inside the epic: tests, cause, command, commit, the run's link and the logs. The open tickets put the epic back In progress; when they merge the sync holds the epic again and the integrator starts again. A failure with no groups opens one ticket for the suite.
- **Close gate.** Moving an epic to Done is refused while its newest finished integrate run says `fail`; the refusal links the run. A later run of any outcome supersedes the `fail`, including one that failed or timed out without a verdict, and the gate is off when the project's integrator is (its e2e command cleared, say), so a stale `fail` never leaves an epic unclosable. `not_run` doesn't block: Andy may close an epic whose run couldn't run.
- **Andy's close.** The owner may close any epic waiting in Ready for review, not only a `needsCheck` one.

## Consequences

- Until the executor gives `integrate` a shell (ADR-0352), each run reports `not_run`, so in a project with an e2e command every finished epic waits for Andy to close it.
- One more run field. Bug tickets are created from agent text: R-AI-858.
- Rounds of bug tickets are bounded by the build and spend caps, not by a count per epic.
- The fix-up's dry run (`epicStageFixes`) still lists a held epic as moving to Done; its write leaves it held.
