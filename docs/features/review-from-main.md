# Reviews started from main

Every PR of this repo is also reviewed by code the PR can't change (AI-1433, ADR-0715). Before, a PR that changed a workflow or a review script got no agent review at all.

**How it works:** when a PR opens, is made ready or gets a commit, the control plane records the commit and starts `.github/workflows/review-dispatch.yml` on `main`. The run asks for its record, reviews that commit, and posts both results back; the control plane posts the checks. A newer commit ends the older review. A run that gives no result in 45 minutes or that GitHub refuses to start (AI-1477), is started again, at most 3 times per commit, by a sweep on the token sync's 30-minute scheduled call. Caps: 6 starts per PR per hour, 60 per project per day; a check says so when one is reached. Drafts, forks, Dependabot PRs and PRs into another branch get none.

**How to use:** nothing to start. Look for two extra checks on a PR's commit, `security-review-main` and `adversarial-review-main`. Open one for the findings. They are a trial beside the required reviews and never hold a PR: green means it would pass, grey means it would fail, was skipped (docs only), or didn't run, and its title says which.

**Reading problems:** Cloud Logging `jsonPayload.component="review-dispatch"` for the calls, `component="run-gate"` for the token, and the run's own page for each agent's full report. Starting the workflow by hand does nothing: without a record the run stops at its first step.

**Next:** AI-1434 makes these the required reviews, here and in managed projects, once they agree with the current ones on 20 PRs, and removes the old workflows. Security: [`docs/security/review-dispatch.md`](../security/review-dispatch.md).
