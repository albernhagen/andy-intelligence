# Merge queue per repo

Every control-plane merge into a default branch (the gate, MCP `merge_pr`, Andy's Merge button) goes through that repo's queue (ADR-0150). One PR per repo merges at a time, oldest clean first. **A PR doesn't need the latest `main`** (AI-607, ADR-0222): a clean PR merges as is, so one merge never makes the other PRs sync and re-run CI. Only a PR GitHub reports as conflicting is synced (sync tasks for agent PRs; otherwise GitHub's update-branch with the App's identity, AI-388), then its checks and both reviews must pass again. Two PRs that pass alone but break together are caught by `main`'s checks (below). A conflict, failed checks or a cap (20 PRs per repo, 3 syncs, 60 minutes) drops it into Needs-you; no longer clean: a ticket comment. A lease on one stored record per repo holds it across both instances.

**While `main` is red** (AI-382, ADR-0154): PRs wait (`main_red`) and merge once it passes. A fix doesn't wait: a PR whose head contains `main`'s tip and passes every check red there merges, and the queue judges past held entries to reach it (AI-596, ADR-0219). Over 30 minutes: one comment on the queue head's ticket, and a "Merges held" line on What's next linking main's checks; never a Needs-you flag, since the red main isn't the ticket's (AI-505, ADR-0199). Shown in the digest and MCP `status`.

**Re-run once first** (AI-595, ADR-0220): before holding, the queue re-runs main's failed required checks once per commit, and nothing merges onto that commit until the re-run finishes (`main_rerun`). Red again: held as above. Green: it moves on and files a `bug` ticket, "Make the `<check>` check deterministic" (a repeat comments on the open one). A pass on re-run is never a fix.

**Merge button** (AI-388, ADR-0157): in Needs-you and the ticket panel (Ready for review). Andy's click waives only what the mode keeps for him (kept and high-risk paths, the mode, his accepted label), pinned to the PR's diff: a new change drops it ("click Merge again"). `merge_pr` follows the mode.

**How to use:** the Merge button; it and `merge_pr` answer `merged`, queued with its place and note, or what holds it. Logs: `merge queue …` (component `merge-queue`).
