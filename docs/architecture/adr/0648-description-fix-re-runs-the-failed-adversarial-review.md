---
title: A description fix re-runs the failed adversarial review
status: proposed (AI-1240; accepted when Andy merges its PR), amended by 0759 (reviews started from main)
date: 2026-12-29
amends: 0026 (a failed review stays failed until a new push or Andy's label), 0293 (review discussion)
---

# 0648 — A description fix re-runs the failed adversarial review

AI-1240. The adversarial review reads the PR description, so some findings are about it. Fixing one means editing the description, which starts no review, so the PR stayed "checks failed" until the next push (PR 1152, Dec 24).

## Decision

- **A description edit re-runs the failed review job.** A new workflow, `adversarial-review-rerun.yml`, runs on `pull_request: edited` when a person (not a `[bot]` login: the App's summary card and preview table edits never fix a finding) changed the body, on a same-repo, non-draft PR. Its action, `agent-review-rerun`, re-runs the failed `adversarial-review` job (`rerun-failed-jobs`) only when the PR head hasn't moved, this role's sticky comment is a completed failing verdict on that head (not "not reviewed"), no run of the check is queued or running, and the newest failed run is this repo's `adversarial-review.yml` run on that head with fewer than 3 attempts.
- **Re-run, not a new trigger on the review workflow.** A re-run replaces the failed check run in GitHub's latest listing, which the merge check reads, so a passing re-run clears the PR and a failing one keeps it failed. An `edited` trigger on `adversarial-review.yml` itself would start a new check suite: its run (even a skipped one) would sit beside the failed one, the merge check counts every review run, and a skipped job counts as a pass on GitHub.
- **The description is read live.** `agent-review-prepare` reads the PR body through the API in every run, not from the event, since a re-run replays the original payload. A failed read fails the step and the check.
- **Never a pass without a review.** The re-run workflow's job is not a required check and has no secrets; it only starts a review. The re-run is a full review of the head with the previous review comment as context, like any review of an already-reviewed head.
- **Spend cap (ADR-0191).** At most 3 attempts of one review run (the first run and 2 re-runs); past that, a push is needed. Title-only edits, edits after a passing review and edits while a review runs start nothing.
- **Carried to managed repos** with the next baseline update PR (`manifest.json`, pinned).

## Consequences

- Anyone who may edit the PR description (its author and people with write access) can start up to 2 more reviews of the head after a failure. They could already re-run the job by hand or push a commit; the re-run sees the previous findings, and only a fix clears a blocker.
- The job holds `actions: write` and checks out the base commit, so only the base branch's action and script run with it.
- The security review is unchanged: a description fix doesn't re-run it.
