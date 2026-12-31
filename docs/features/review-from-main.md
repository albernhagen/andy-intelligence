# Reviews started from main

A PR of this repo that changes a workflow or a review script is reviewed by code the PR can't change (AI-1433, ADR-0715). Its own review workflows get no model token, so before this only Andy read it.

**How it works:** when such a PR opens, is made ready or gets a commit, the control plane records the commit and starts `.github/workflows/review-dispatch.yml` on `main`. The run reviews that commit and posts both results back; the control plane posts the checks. A newer commit ends the older review. A run that gives no result in 45 minutes, or that GitHub refuses to start (AI-1477), is started again, at most 3 times per commit, by a 30-minute sweep. Caps: 6 starts per PR per hour, 60 per project per day. Drafts, forks, Dependabot PRs and PRs into another branch get none.

**After a review ran** (AI-1519, ADR-0759):

- **Accept the findings:** Andy adds `security-accepted` or `review-accepted`. That check turns green on this commit, no agent runs, and the PR still waits for Andy to merge it. Anyone else's label changes nothing. Taking the label off brings the review's own result back.
- **Fix the description:** when the adversarial review failed, a person's edit of the description starts it again on the same commit. The check stays red until it passes. A bot's edit or a new title starts nothing.
- **Leftover small findings:** on an agent PR whose review fix tasks are used up, 1 to 3 should-fix or question findings become tickets, and the adversarial check turns green. Never with a blocker, and never for the security review.
- **A push** removes the three labels, and the new commit gets its own review.

**How to use:** nothing to start. Look for the checks `security-review-main` and `adversarial-review-main`: green passed, red has findings to fix, grey wasn't reviewed (its title says why). When both are green and the PR only edits workflows without adding access, it merges by itself ([workflow edits](workflow-edits-merge.md)). Otherwise Andy merges it.

**Reading problems:** Cloud Logging `jsonPayload.component="review-dispatch"` for the calls, `component="run-gate"` for the token. Starting the workflow by hand does nothing: without a record the run stops at its first step. Security: [`docs/security/review-dispatch.md`](../security/review-dispatch.md).
