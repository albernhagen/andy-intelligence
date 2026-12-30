---
title: Autopilot closes an unowned PR whose Needs-you note recommends closing it, and Undo reopens it
status: proposed
date: 2026-12-30
amends: 0247 (a new Autopilot action that closes a PR on GitHub)
---

# 0687 — Autopilot closes an unowned PR whose Needs-you note recommends closing it, and Undo reopens it

AI-1413.

## Cause

An unowned PR (one no ticket owns, AI-730) that waits over a day gets its owner ticket flagged Needs-you `pr_unowned`, with a note that ends with exactly one recommendation (AI-993). For an App PR that conflicts with main, or a PR whose required checks failed and whose fix ticket closed, that recommendation is "close it": the App opens a fresh PR from main. Andy's only job on such a row is pressing Close on GitHub (for example MEDI-261), which is what Autopilot is for (ADR-0247).

## Decision

- **Act:** with Autopilot on and the project not paused, on each pass Autopilot reads the project's `pr_unowned` flags (at most 20). When a note's one recommendation is `close`, it reads the PR, closes it through `CodeHost.closePullRequest` (refused for a fork, a moved head, or a PR no longer open; the head branch is never deleted), cancels the owner ticket and logs `close_unowned_pr` with the PR's number and link.
- **Ask:** any other recommendation stays Andy's: `merge` (Autopilot never merges), `review_merge` (a kept path), and `rebase`, `merge_main`, `rerun`, `fix` (no rule). Autopilot off, an earlier Undo on the ticket, or the shared daily cap of 10 used also leave it, each with its "Why you" line.
- **Cap:** the action counts against the shared daily cap and the pass budget. A close that fails or is refused gives its slot back.
- **Undo:** a new `CodeHost.reopenPullRequest` reopens the PR and comments; then the owner ticket goes back to its stage with its flag. Refused with the reason when the PR merged since, its head branch was deleted (GitHub refuses the reopen), or it can't be read. An undone ticket is never closed by Autopilot again.

## Consequences

- Good: stale App PRs leave Andy's inbox without his click, and each close can be undone while the branch exists.
- Bad: a wrong note closes a PR Andy wanted. The note is the platform's own (fixed wording from host facts), and Undo reopens it. A new write to GitHub (reopen) behind the port (R-AI-1413).
- Managed projects get it with no change: the control plane runs Autopilot for every project with it on.
