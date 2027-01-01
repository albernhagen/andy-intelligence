---
title: "Autopilot reverts and retires changes their records judged"
status: accepted, amended by 0797 (Undo also closes a PR updated from main by a clean merge)
date: 2026-12-23
---

# 0512 — Autopilot reverts and retires changes their records judged

AI-947, step 7 of epic AI-938. Change records (ADR-0507) store whether a merged improvement helped, but nothing acted on the verdict: rules only piled up, and `AGENTS.md` sits at its word budget.

## Decision Outcome

- After each change record verdict pass, for each project with Autopilot on and not paused, the platform (the App) opens:
  - a **revert PR** for a record whose verdict is `worse`: a rule from an accepted config proposal is taken out of its file on a new `rules-retire/` branch; a code change (a platform fix) gets GitHub's own revert of its merged PR (`CodeHost.revertPullRequest`, the GraphQL `revertPullRequest` mutation);
  - a **retire PR** for a rule whose verdict is `no_effect` on two windows: the after window, then the 14 days after it, read once that closes and compared with the same before window and the same rule (`changeVerdict`, already extended, so a thin window is `not_enough_data`).
- Each PR's description names the record, its signal and its numbers. Each is logged in Autopilot's log (`revert_change`, `retire_rule`, subject `change_record`) with Undo, which closes the PR while it is open and only the App's, and is refused once it merged.
- At most 2 such PRs per project per week (Monday to Sunday, UTC), undone ones included, under their own cap rather than Autopilot's 10 a day. One per record ever: the record stores its follow-up, so an undone PR never opens again.
- Nothing merges these PRs on their own; kept paths stay Andy's (ADR-0124). A code revert opens as a draft; once Andy marks it ready, it is an ordinary App PR and the merge mode applies. Manual and Automatic autonomy open none, as Autopilot is off there.
- Reads are capped: the newest 20 records per project, at most 5 second-window reads a pass across projects.
