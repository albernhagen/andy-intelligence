---
title: A build's leftover steps become tickets, Andy's as their own flagged ticket
status: proposed (accepted when merged); amended by 0785 (a check the build couldn't run is no hand-off; a repeated step joins its open ticket)
date: 2026-12-22
---

# 0452 — A build's leftover steps become tickets

AI-989. Builds ended with steps they couldn't do as prose in their summary (MEDI-21: "run make staticcheck", "add this step to ci-project.yml"; MEDI-16: "paste the image digests"). Nobody picked them up.

## Decision Outcome

The build result schema gains `handOffs`: each a `step`, a `why` and `onlyAndy`. A build that stands (its PR opened) files one ticket per step, in its ticket's epic, linking back to it, after the run is recorded (a replayed report files nothing):

- **Platform steps** land in Ideas as chores. Agent-made tickets never build on their own, so one build can't chain paid runs.
- **Andy-only steps** are a separate ticket assigned to Andy, flagged with the existing `todo` cause ("A step for you"); its description is the step and Move to Done settles it.

At most 3 tickets per build; further steps are written out in the build's report comment. A failed build files none, since its retry would repeat them. Step text is ticket text only, never run (R-AI-989).

Rejected: flagging the build's own ticket with a new `hand_off` cause (the refine assumption). A ticket holds one Needs-you reason, so it would overwrite, or be overwritten by, the `merge_hold` flag of a PR only Andy merges, and its Move to Done would close a ticket whose PR is still open. Reusing `todo` adds no cause (one in, one out).

### Consequences

- Good: leftover work is visible and tracked; Andy-only steps show in Needs-you with the step as the plan.
- Bad: Andy reads agent-chosen text in Ideas and Needs-you.
- The PR's release-note "Needs you" line is now written from the Andy-only steps (AI-1129); agents no longer write `releaseNote.needsYou`, which is still read on older results.
