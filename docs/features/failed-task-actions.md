# Failed builds act on their cause

A failed build no longer just retries once and lands in Needs-you (AI-654, ADR-0237). It acts on its cause (ADR-0236):

- **The platform's fault** (an executor limit or sandbox block the executor reported) on a build, refine, update from main or fix task (AI-952, ADR-0323): no retry. A ticket "Fix platform: <cause> stopped <KEY>'s build" (or "…'s update from main", "…'s fix task") is filed in project AI (one per failure signature; another ticket failing the same way waits on the same one) and its build starts. The failed ticket is blocked by that fix, with a comment naming it, not in Needs-you (an In progress one goes back to Ready). When the fix is Done, a build or refine starts again on its own; an update from main or a fix task runs again on its own trigger.
- **Its checks failed**: the retry's prompt carries the failed checks' output and the summary. If the retry fails its checks too, the ticket goes back to Up next with the failure as its sent-back reason, so refine reworks it (narrower criteria, a split) before the next build. Once per ticket.
- **It hit the usage limit** (`quota`, AI-869, ADR-0326): after the retry, Autopilot starts it again once the quota reading shows the limit reset, at most once per ticket per 24 hours ([Autopilot](autopilot.md)).
- **It timed out on both attempts** (`timeout`, AI-869): Autopilot sends the ticket back to Up next once, asking refine to narrow or split it. Again after that: Needs-you with the cause.
- **Anything else**: one retry, then Needs-you with the cause, as before.

Needs-you only when a step needs you: a fix whose build couldn't start (builds off, routing) shows **Start fix build** on the fix ticket; a ticket whose restart was refused, or whose fix was cancelled unfixed, shows **Start build**; a ticket sent back while auto-refine is off shows **Refine with Claude**. Past 3 fixes for one project in 24 hours nothing is filed automatically. Any ticket still in Needs-you for a platform failure (past the cap, a fix ticket's own, a local task's) shows **Have the platform fix it** (MCP `fix_platform`): it files or reuses the fix and starts its build, with no cap since you clicked it, and the ticket waits on the fix. The task log stays a link.

**How it works:** when an agent task ends failed, the control plane reads the cause the executor reported (platform fault, failed checks, quota, timeout or other) and takes that cause's action: retry, file a platform fix, send back to Up next or flag Needs-you. It works for every project, since the runs are the control plane's.

**How to use:** Automatic once Builds are on. The ticket's timeline says "Waiting on platform fix AI-N…", then "Platform fix AI-N is Done: its build started again", or "Back to Up next, so refine re-reads the ticket…". The board shows the waiting ticket blocked by the fix.
