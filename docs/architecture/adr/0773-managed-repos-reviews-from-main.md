---
title: Managed repos get reviews started from their main, through the platform's shared workflow
status: proposed (accepted when Andy merges its PR), amended by 0784 (this repo's daily cap, and branch rules that make these reviews the required checks)
date: 2027-01-01
amends: 0715 (this repo only, and its own workflow held the jobs), 0745 (managed repos' workflow edits all waited), 0759 and 0762 (managed repos had no reviews from main, so their rules covered this repo only)
---

# 0773 — Managed repos get reviews started from main

AI-1521. Only this repo had `review-dispatch.yml`, the workflow that reviews a PR from `main`'s code. In a managed project (another repo the platform runs) a PR that changed a workflow got no agent review and always waited for Andy.

## Decision

1. **One shared workflow holds the jobs:** `.github/workflows/review-dispatch-run.yml`. This repo and every managed repo have a small `review-dispatch.yml` that calls it at `@main`, as the system security review does (ADR-0197). Managed repos get theirs from the project baseline.
2. **The platform brings the code, the repo brings the context.** Scripts, procedures and result schemas come from the platform at the commit the shared workflow runs from. The threat model, its area and risk files and the working tree come from the repo's own `main`. Nothing comes from the PR's checkout.
3. **The control plane answers only jobs of the shared workflow.** `/review/dispatch/<id>` also checks the token's `job_workflow_ref`. Without that, a repo whose own `review-dispatch.yml` was changed on `main` could post verdicts from steps the platform didn't write.
4. **Which repos:** every enabled project's public repos that have the file on a default branch named `main`. In any other repo nothing starts and the PR waits for Andy.
5. **Limits are per project:** 60 starts a day, and 60 calls a minute to the API. The 30-minute retry pass handles each project by itself.
6. **The merge rule is ADR-0745's, unchanged.** It reads the control plane's record, so it needed no managed case.
7. **In these repos only that record counts as the review** (ADR-0762), and the owner's labels, moved findings and description edits work as here (ADR-0759). The owner is the account that owns that repo. A repo that can't start a review from `main` keeps today's rules: its PR's own review workflows and comments count, and a PR that changes a workflow waits for Andy.
8. **The secrets check doesn't read which workflow the started file calls.** It hands out the model token when the App started `review-dispatch.yml` on the repo's `main` for an open record. Only the API checks for the shared workflow, so a changed file on `main` could read the token but not post a verdict.

## Options considered

- **Copy the whole workflow into each managed repo, pinned.** Rejected: an old pin keeps an old review, and the API couldn't tell the platform's steps from edited ones.
- **Check out the platform at `main` by name.** Rejected: `main` can move between the jobs of one run, so the scripts might not be the commit the token names.

## Consequences

- A change to the shared workflow or `scripts/review-*` reaches every managed repo when it merges. Those files stay Andy's to merge.
- A managed repo's workflow edits can now merge without Andy on Autopilot: [R-AI-1521](../../security/risks/R-AI-1521.md).
- Each such PR costs two reviews on the shared Claude subscription, at most 60 starts per project per day.
- No new credential, App permission or IAM grant.
- To undo for one project: turn the file off in its platform files settings, or remove it from `main`.
