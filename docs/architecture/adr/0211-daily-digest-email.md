---
title: "Daily Needs-you digest email, scheduled on the email flush queue"
status: proposed
date: 2026-12-05
---

# 0211 — Daily Needs-you digest email

AI-558. Andy, 2026-12-05: a daily email digest of all pending refinement questions and Needs-you actions.

## Decision

- **One email a day, across every project.** At `hour` (default 7) in `America/Denver`, one plain-text email lists what waits on Andy: brief, plan and milestone-interview questions, epic breakdowns, Needs-you tickets, milestone reviews, PRs waiting for his merge, security alert groups. Each line links to the page where he settles it; only links on the app's origin are kept, agent text goes through `plainLine` (as ADR-0060's emails). Nothing waiting: no email.
- **Global, on by default.** Settings live on the email ledger (`EmailNotifyState.digest`: `enabled`, `hour`, `lastDay`, `lastOutcome`, `lastRunAt`), optional so older records read as the defaults. No per-project switch: every project, managed ones included, is in it from the start. Web: Settings → Email; MCP: `set_daily_digest`, `send_digest_now`.
- **No new infrastructure.** The next run is one named Cloud Tasks task on the run watchdog queue (the email flush path, `POST /notify/email/flush`, same invoker token), queued at start, after each run or flush, and after a settings change. Each call claims the local day atomically, so a repeat, early or late call sends at most one digest a day (the cap, ADR-0191). A failed send queues its own retry 15 minutes later, up to 4 failures a day, and calls before then send nothing (one failure per retry cycle); a call that finds a run in flight queues a try for when that claim goes stale; the run's reads and send are bounded at 45 s, a claim with no outcome after 2 minutes (a cut-off run) may be claimed again, and only the run holding the claim records its outcome. A later hour set after today's digest ran waits for tomorrow.
- **Read only.** It reads the inbox's sources; security alerts through the plain reader, never the read that starts bumps (AI-518).
- "Send digest now" counts toward the 20-a-day Needs-you email cap, as a test send does, and is limited to 5 a minute per instance before any read, so a looping caller is bounded.

## Consequences

- If the queued task is lost and no instance starts that day, the digest waits for the next start, flush or settings change; a late digest is still one a day.
- The scheduled digest is not counted against the 20-a-day Needs-you email cap; a manual send is.
- Risk: [R-AI-77](../../security/risks/R-AI-77.md).
