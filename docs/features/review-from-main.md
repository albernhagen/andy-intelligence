# Reviews started from main

A PR that changes a workflow or a review file is reviewed by code the PR can't change, here (AI-1433, ADR-0715) and in managed projects (AI-1521, ADR-0773). Its own review workflows get no model token, so before this only Andy read it.

**How it works:** when such a PR opens, is made ready or gets a commit, the control plane records the commit and starts the repo's `.github/workflows/review-dispatch.yml` on `main`, which calls the platform's shared workflow. The run reviews that commit and posts both results back; the control plane posts the checks. A newer commit ends the older review. A run that gives no result in 45 minutes, or that GitHub refuses to start (AI-1477), is started again, at most 3 times per commit, by a 30-minute sweep. Caps: 6 starts per PR per hour, 60 per project per day. Drafts, forks, private repos, repos without the file on `main`, Dependabot PRs and PRs into another branch get none.

**How to use:** nothing to start. A managed project gets the file with its next platform files PR. Look for the checks `security-review-main` and `adversarial-review-main`: green passed, red has findings to fix, grey wasn't reviewed (its title says why). When both are green and the PR only edits workflows without adding access, it merges by itself ([workflow edits](workflow-edits-merge.md)). Otherwise Andy merges it.

**Reading problems:** Cloud Logging `jsonPayload.component="review-dispatch"` for the calls, `component="run-gate"` for the token. Starting the workflow by hand does nothing: without a record the run stops at its first step. Security: [`docs/security/review-dispatch.md`](../security/review-dispatch.md).
