# Daily digest

A model-written summary of yesterday on top (days end at midnight Mountain time; AI-323, ADR-0137): what Andy can now do, one line per milestone or epic, each with its tickets and PRs. The first read after midnight starts its one agent task; a failure says why and offers one retry. Then exceptions (failed tasks, PRs closed unmerged, rework, reverts, review blockers, tickets waiting on Andy or blocked, dispatch idle, quota at reserve), then Autopilot's choices in the window (AI-721: what it did, on what, why, the item's page and where its Undo is), then merges (who, gate verdict, cost), in progress, totals (ADR-0081).

**Handover** (AI-385; live window only, computed on read):

- **Open PRs** (up to 20): each with one sentence per wait reason the merge gate recorded (`mergeVerdict`); no code-host call.
- **Next up** (up to 10): Ready tickets in dispatch order, each starts now, next or skipped with why, then why nothing more starts: a dry run of the dispatcher's checks (`next-up.ts`) that starts nothing.

Each says when cut short. A live window's totals also count the open stalls ([stalls.md](stalls.md), AI-987), and its Stalls section lists each with what was done about it (a step started, or the platform ticket it waits on; AI-988). Not shown: which check failed, why a session's PR waits, night-launch limits, a plan awaiting Andy, spend caps; the build-run cap of a ticket unchanged in the window (its item says so).

**How it works:** the API builds What's new on read from yesterday's tickets, PRs and agent tasks. The first read after midnight starts one agent task that writes the summary; the Handover is computed on read with no code-host call.

**How to use:** What's new in a project shows its exceptions first, then Autopilot's choices, then Open PRs and Next up, with a 24 hours window (`/p/AI/digest` opens it; AI-341); MCP `digest` with `project`, optional `hours`, `until` (also returns the [weekly Needs-you report](needs-you-weekly.md)); `GET /api/projects/ai/digest`; retry a failed summary: What's new → **Retry once**, MCP `retry_digest_summary`
