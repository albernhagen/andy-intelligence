---
title: The control plane applies override labels, moved findings and description edits to reviews started from main
status: proposed (accepted when Andy merges AI-1519's PR), amended by 0773 (managed repos with reviews from main too) and 0784 (on every PR where the branch rules name the App)
date: 2026-12-31
amends: 0481 (a move passes the check through a label run), 0648 (a description fix re-runs a workflow job), 0715 (nothing changed a verdict's check), 0762 (findings of a review from main never moved, and any accepted label stopped a fix task)
---

# 0759 — The control plane applies override labels, moved findings and description edits to reviews started from main

AI-1519. Three things can change a review's result without a push: Andy's `security-accepted` and `review-accepted` labels, leftover findings moved to tickets (ADR-0481), and a new review after a description edit (ADR-0648). All three ran in the PR's own workflows, so they did nothing for a review started from `main` (ADR-0715).

## Decision

1. **GitHub's signed webhook is the input.** For a label, an edit or a push the control plane keeps who sent it (the repo's owner, another person, or a bot), when, and which label. A workflow's own token always sends as `github-actions[bot]`, so it is never the owner.
2. **Only the owner's label accepts; anyone's removal takes it back.** The acceptance is stored for one reviewer on one commit. The stored verdict stays as it is, and removing the label posts its check again. The newest change by GitHub's time wins, and a removal wins a tie, so late or repeated deliveries can't accept again.
3. **Moved findings count from the control plane's record only.** Fix tasks answer the findings first, as on every agent PR (ADR-0762). Once the PR's review fix tasks are spent, the platform reads the findings from the stored verdict, files the tickets and records the move. If the record isn't saved, the tickets stay, the check stays red and Andy is told. It refuses a blocker, more than 3 findings and any commit whose security review didn't pass. The `review-deferred` label is only for people to see: whoever adds it, it changes nothing.
4. **A person's description edit starts the adversarial review again** on the same commit when its last verdict failed, within the caps that already hold: 3 starts per commit, 6 per PR per hour, 60 per project per day. The security review doesn't run again and keeps its verdict. The check stays red during the second review, and also when that review can't start or gives no result.
5. **A push ends all of it.** Acceptances and moves made before the push are dropped, on older commits too, and the control plane takes the three labels off the PR.
6. **None of this is a pass for merging a workflow edit** (ADR-0745): that check still reads the two verdicts. The merge check still waits for Andy while an accepted label is on the PR.
7. **Accepted or moved findings start no fix task.** Only what this record holds counts, so a label someone else added changes nothing here either.
8. **The label step runs before the merge check sees the same event,** and the delivery waits for it.

## Options considered

- **Read the labels on the PR when a check is posted.** No stored state. Rejected: a label on the PR doesn't say who added it, and a PR's workflow can add one.
- **Ask GitHub's issue timeline who added the label.** Rejected: more calls per event, and it can't order two deliveries that arrive together.
- **Show the check as running during the second review.** Rejected: a run that is lost would leave a failed review looking unfinished.
- **Run both reviews again after an edit.** Rejected: twice the quota, and a second chance for a failed security review without a code change.

## Consequences

- The labels are stricter here than on ordinary PRs, where anyone who can add a label passes the check.
- Someone acting as Andy's GitHub account, a Claude session among them, counts as the owner, as on every other PR.
- A review from `main` can't run again on the same commit for a fix task's answers. When the last allowed fix task only answers, the findings move at once; when a fix task is still left, they go to Andy, as ADR-0762 says.
- No new GitHub permission: labels use Issues write, which the App already has.
