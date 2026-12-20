# Failed builds act on their cause

A failed build no longer just retries once and lands in Needs-you (AI-654, ADR-0237). It acts on its cause (ADR-0236):

- **The platform's fault** (an executor limit or sandbox block the executor reported): no retry. A ticket "Fix platform: <cause> stopped <KEY>'s build" is filed in project AI (one per failure signature; another ticket failing the same way waits on the same one) and its build starts. The failed ticket goes back to Ready, blocked by that fix, with a comment naming it, not in Needs-you. When the fix is Done, its build starts again on its own.
- **Its checks failed**: the retry's prompt carries the failed checks' output and the summary. If the retry fails its checks too, the ticket goes back to Up next with the failure as its sent-back reason, so refine reworks it (narrower criteria, a split) before the next build. Once per ticket.
- **It hit the usage limit** (`quota`, AI-869, ADR-0326): after the retry, Autopilot starts it again once the quota reading shows the limit reset, at most once per ticket per 24 hours ([Autopilot](autopilot.md)).
- **It timed out on both attempts** (`timeout`, AI-869): Autopilot sends the ticket back to Up next once, asking refine to narrow or split it. Again after that: Needs-you with the cause.
- **Anything else**: one retry, then Needs-you with the cause, as before.

Needs-you only when a step needs you: a fix whose build couldn't start (builds off, routing) shows **Start fix build** on the fix ticket; a ticket whose restart was refused, or whose fix was cancelled unfixed, shows **Start build**; a ticket sent back while auto-refine is off shows **Refine with Claude**. Past 3 fixes for one project in 24 hours nothing is filed: the ticket shows the platform failure with its task log, as before. Works for every project: the runs are the control plane's.

**How to use:** Automatic once Builds are on. The ticket's timeline says "Waiting on platform fix AI-N…", then "Platform fix AI-N is Done: its build started again", or "Back to Up next, so refine re-reads the ticket…". The board shows the waiting ticket blocked by the fix.
