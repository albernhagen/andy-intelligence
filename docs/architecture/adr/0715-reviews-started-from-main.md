---
title: The control plane starts both PR reviews from main's code and keeps their verdicts
status: proposed (Andy agreed on 2026-12-30; accepted when he merges its PR), amended by 0745 (only a PR its own reviews skip is reviewed from main, and the verdict now counts) and 0762 (findings, comments and who may write them) and 0759 (labels, moved findings and description edits) and 0773 (managed repos too, through one shared workflow) and 0784 (the required checks, for every PR, where the branch rules name the App)
date: 2026-12-31
amends: 0608 (a PR that changes a review file got no agent review)
---

# 0715 — The control plane starts both PR reviews from main's code and keeps their verdicts

AI-1433, from the spike [AI-1367](../../spikes/AI-1367.md). A `pull_request` workflow runs the PR's own copy of its files. So a PR that changes a workflow or a review script gets no model token and no agent review (ADR-0608), and Andy reads it alone. The review's memory is a PR comment, which any workflow of the PR can edit.

## Decision

1. **Main's code runs.** On each new commit of a same-repo PR that is ready for review, the control plane starts `.github/workflows/review-dispatch.yml` on `main`. The PR is never checked out: its commit arrives as git objects, and the files it changed as `.txt` copies in `.review/head/`.
2. **The control plane says what is reviewed.** The run's inputs are a PR number and a record id. The commit comes from the record, over `GET /review/dispatch/<id>` with the run's Actions OIDC token, and only the run started for that record gets it.
3. **The secrets check opens `review` only for that run.** A run of this workflow on `main` needs the App as the starter of this attempt and an open record. Everyone else's run gets no token.
4. **The verdict and the last review live in the control plane** (`ReviewDispatchLedger`). `POST /review/dispatch/<id>` takes both results once, while the record is open and the commit matches. A new commit closes the older record, so a late result is dropped. Nothing is read from a PR comment.
5. **The agent can't post a verdict.** Three jobs: one reads the record, one runs the agents with the model token and no OIDC permission, one reports with OIDC and no secret.
6. **Results are App check runs** named `security-review-main` and `adversarial-review-main`. They are not required. A failed one is `neutral` and says it would fail, so a trial review can't alarm or hold a PR.
7. **Caps (ADR-0191):** 6 starts per PR per hour and 60 per project per day, retries included. A run with no result after 45 minutes is ended and started again, at most 3 times per commit.

It runs for this repo only. The required checks, the kept paths and managed projects are unchanged until AI-1434 moves the required checks to the App.

## Options considered

- **`pull_request_target`:** runs main's workflow with secrets on any PR event. Rejected: repo rules forbid it, forks could start it, and the commit would come from the event instead of a record.
- **Commit statuses, or checks by the job's own token:** a PR's workflow can post both under any name. Rejected.
- **One record and run per reviewer:** settles each on its own, at twice the starts and a second place for the two to disagree. Rejected.
- **Verdict from the control plane's own rules:** the pass rule would then exist twice. The report job runs `review-gate.mjs` from `main`, which the agent can't change.

## Consequences

Until AI-1434 each push here is reviewed twice, which roughly doubles the review share of the subscription quota. In exchange the two verdicts can be compared per commit before the old review goes away. PR text still reaches the agent and can still try to talk it round: R-AI-1433.
