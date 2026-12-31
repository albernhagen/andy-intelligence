---
title: A failed build acts on its cause - platform faults file a platform fix, failed checks retry with context then go back to refine
status: proposed; amended by 0326 (quota and timeout failures retry later) and 0716 (a cancelled fix starts its tickets again once)
date: 2026-12-08
amends: 0236 (the retry policy it left unchanged)
---

# 0237 — A failed build acts on its cause

AI-654: Failed tasks act on their cause without Andy (epic AI-651: Make failed agent tasks fix themselves). Andy, 2026-12-08, on MEDI-12: "My only CTA is to start the build task again which would fail every time. That's the part that needs to be autonomous."

## Context and Problem Statement

ADR-0236 gives every failed task a stored cause (`Run.failure`), but every failure still got the same policy: one automatic retry, then Needs-you. A platform fault (the executor's patch cap, a sandbox block) repeats on the retry and then waits on Andy, though only a platform change can fix it. A build whose own checks fail retried blind, without the failure it should fix.

## Decision Outcome

Act on the cause, like a red main starts its own fix (ADR-0225). Every project's builds, managed ones included: the runs are the control plane's.

| Cause                                                | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform's fault (`failure.platform`, a cloud build) | No retry. `PlatformFixes` (`packages/domain/src/platform-fixes.ts`) files one `bug` ticket in the platform's project (`ai`), "Fix platform: <cause> stopped <KEY>'s build", per **signature** (cause + evidence with digits and quotes folded, hashed), moves it to Ready and starts its build. The failed ticket goes back to Ready, `blockedBy` the fix, its flag cleared, with a comment naming the fix. Another ticket failing with the same signature waits on the same open fix.   |
| The fix reaches Done                                 | Each Ready ticket in any project blocked by it, whose last build failed for the platform, starts its build again. A refused restart (a build cap, builds off) flags it Needs-you `platform_restart` with **Start build**; no free slot with auto-build on: it waits in Ready for the dispatcher.                                                                                                                                                                                         |
| `checks_failed`                                      | The retry's prompt carries `<previous-attempt>`: the failed checks' output tails (≤ 5 checks, 2,000 characters each) and the summary, escaped JSON, marked untrusted. If the retry's checks fail too, the ticket goes back to Up next with `sentBackReason` "Its build failed its checks twice: …"; refine's prompt reads it and is told to make the ticket buildable. Once per ticket; a second time flags as before. Auto-refine off: flagged `not_ready` with **Refine with Claude**. |
| Anything else                                        | As before (ADR-0236): one retry, then Needs-you with the cause.                                                                                                                                                                                                                                                                                                                                                                                                                          |

### Caps (ADR-0191)

- One open fix ticket per signature; at most 3 fix tickets filed for one project per rolling 24 hours (`PLATFORM_FIX_DAILY_CAP`). Past the cap nothing is filed: the failed ticket is flagged as before (ADR-0236, no retry, its task log) with a comment saying the cap was reached.
- When the fix's build can't start for a reason other than a busy slot, the fix ticket is flagged Needs-you `platform_fix` with **Start fix build**; the failed ticket still waits on it.
- A fix cancelled unfixed hands its waiting tickets back: the blocker is dropped and each is flagged `platform_restart` with **Start build**.
- A fix ticket's own platform failure never files another fix (it flags as before).
- Fix builds and restarts are ordinary builds: Builds switch, dial, global cap and the per-ticket build cap apply; fix PRs merge through the gate, kept paths stay Andy's (ADR-0124).

### Not decided here

- Waiting out a `quota` reset or retrying a `timeout` later: still one retry, then Needs-you (a follow-up).
- Plan and refine tasks the platform fails keep ADR-0236's flag with no restart.

### Consequences

- Good: a platform fault on any project becomes platform work at once, day or night, and the ticket resumes on its own when it is fixed; Andy's inbox gets only a capped or refused fix, each with a button that solves it.
- Good: a build that failed its checks retries knowing why, and a ticket that can't pass them is reworked by refine instead of retried.
- Bad: the fix ticket quotes the executor's line, which can hold agent-chosen names (a path). It is one line, ≤ 200 characters, backticks and brackets replaced, labelled untrusted, and the build prompt treats ticket text as data (R-AI-654).
- Bad: a managed project's failures start builds in the platform's repo; capped per project per day.
- Risk: [R-AI-654](../../security/risks/R-AI-654.md).
