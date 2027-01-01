---
title: For a PR reviewed from main, the control plane's own record is the only source of its review
status: proposed (AI-1518; accepted when Andy merges its PR); amended by 0759 (leftover findings can move to tickets, only the owner's label settles a fix task) and 0773 (managed repos with reviews from main too)
date: 2026-12-31
amends: 0715 (a review from main posted only a check), 0097 (who may post findings), 0293 (where fix tasks read a review), 0481 (whose leftover findings become tickets), 0710 and 0706 (where the packages a review looked up are read)
---

# 0762 — For a PR reviewed from main, the control plane's own record is the only source of its review

AI-1518. A PR that changes a workflow or a review script is reviewed by a run on `main` (ADR-0715). That run's findings reached only a check. Fix tasks, the merge check and the new-package check read findings from `POST /review/findings` or from a comment by `github-actions[bot]`. The PR's own workflow can write both, so for these PRs neither proves anything.

## Decision

1. **The review run's report carries its findings.** `POST /review/dispatch/<id>` takes an optional `findings` list per reviewer, in the shape and with the severity check of `POST /review/findings`, and stores it in the same place. A report without the list keeps the verdict and leaves the stored findings alone.
2. **The App posts one comment per reviewer, for people.** It names the reviewed commit and is updated by the next review. Nothing reads it back. If it can't be posted, the verdict stays and the failure is logged.
3. **Readers use the kept text.** For a PR reviewed from `main`, the merge check, fix tasks, the new-package checks and the packages PR rule read the text the control plane keeps for that exact commit. They never read a comment. No kept review means no findings and no packages looked up, so the PR waits.
4. **"Reviewed from main" means** the PR changes a file the review jobs run now, or the control plane saw it do so before. Every event of an open PR that isn't from a fork is checked, and the PR is marked before a draft is skipped or a cap applies. The mark counts after the PR drops the change: a run of its earlier commit could still post a comment or findings naming the next commit.
5. **`POST /review/findings` answers `403` for such a PR**, and `503` when the control plane can't tell.
6. **Onboarding's "reviewer works" step** passes on a completed review in the record. A review bot's comment on a PR in the record doesn't count.
7. **A label settles a fix task, not the merge.** A failed review whose findings are accepted by `security-accepted` or `review-accepted` starts no fix task. The kept verdict stays failed for the merge check, and the label itself leaves the merge to Andy, as before.

## Options considered

- **Read the App's comment back**, since only the App can write as itself. Rejected: anyone with write access, a workflow's token included, can edit a comment, and its author stays the App.
- **Decide from the PR's current files only.** One read less, and a PR that dropped its workflow change would be back to normal. Rejected: that is the forged-comment case in point 4.
- **Settle everything from the record, with no comment.** Rejected: people read the PR, not the control plane.

## Consequences

- A PR that touched a review file and then dropped it gets no fix task for its own reviews' findings, and a new package in it waits for Andy, until its mark ages out (the newest 1,000 such PRs per project are kept). A new PR has neither limit.
- The mark needs a GitHub event that arrives while the change is in the PR. If every event of those commits is lost, or handled only after the change was dropped, the PR counts as an ordinary one (R-AI-1518).
- A review from `main` can't run again on the same commit. A fix task that only answers its findings therefore sends them to Andy, and they never move to follow-up tickets.
- Managed repos have no reviews from `main`, so nothing changes for them.
- The old comment and the job that records findings stay until the last ticket of this split.
