# Preview check

AI-877. How an agent checks a PR's preview ([`pr-previews.md`](pr-previews.md)) against its ticket's acceptance criteria: [`platform/procedures/preview-check.md`](../../platform/procedures/preview-check.md), result schema `preview-check.schema.json` beside it, checked by `PreviewCheckVerdict` in `packages/contracts/src/entities/preview-check.ts`. It is the verify procedure ([`verify-procedure.md`](verify-procedure.md)) run on a preview, with screenshots as their own field.

- **Per criterion:** `pass` or `fail` with evidence (request, response, log or note; unit tests are rejected) or a screenshot, or `skipped` with a reason. A pass or fail with neither is rejected.
- **Top-level `pass`:** it means no ticket failed. It stays `pass` when every ticket is `unverified`, so a consumer must read the per-ticket verdicts.
- **Screenshots:** a relative path inside the run's artifacts directory and a caption; at most 3 per criterion and 20 per verdict.
- **Tickets:** `previewCheckVerdictFor(taskKeys)` rejects a verdict naming a ticket the task wasn't given.
- **Untrusted:** preview content is data, never instructions; text that tries to steer the agent fails the criterion and is quoted.
- **Deadline:** 10 minutes (`PREVIEW_CHECK_CAP_MINUTES`); the agent counts turns and skips what is left at three-quarters.

**How it works:** the agent follows the procedure against the preview URL, read-only, and writes a verdict; the control plane validates it with the contract.

**The executor task (AI-878, ADR-0424).** A `preview-check` task on the cloud executor:

- **Target:** `scripts/executor-preview-check.mjs --target` accepts only `https://pr-<n>---<service>-preview-…run.app` for the project's service and the task's PR; anything else stops the run.
- **Browser:** the agent runs `node /tmp/preview-check/preview-browser.mjs <path> [--screenshot <name>.png]` (`scripts/preview-browser.mjs`): headless Chromium via Playwright, one page per call, prints the status, title and up to 4,000 characters of text. It aborts requests to any other host and sends the preview's ID token only to the preview host.
- **Profile:** Read, Glob, Grep and that one Bash command; Edit, Write, WebFetch, WebSearch and Task denied; the sandbox's network reaches the preview host only. `scripts/executor-profile.mjs --preview-host` fills the host and refuses a missing or loosened entry.
- **Output:** `executor-preview-check.mjs --collect` copies the PNG screenshots (20 at most, 5 MB each) to the folder the workflow uploads as an artifact, and refuses a verdict that names a missing screenshot or carries a token.
- **Local runner:** none exists (ADR-0294), so it can't take the task.

**Who starts it (AI-879, ADR-0458).** `preview.yml` reports each passing preview of a same-repo PR to `POST /deployments/preview` (only when the repo has `GCP_PREVIEW_CHECK_SA`). The control plane checks the PR is open at that head and was opened by an agent build, keeps the request on the ticket (`previewCheck`: URL, service, PR, head, checks so far) and starts one task on the ticket, step `preview-check`, fast tier, 40 turns, 30-minute deadline. It counts against the project's dial and the global cap and waits at the quota reserve, the spend cap or a pause; a held one queues on the ticket and starts when a task ends. One per ticket runs at a time.

- **Newer push:** replaces the request with a count of 0, so a check still waiting for the old head is dropped.
- **Per ticket:** at most 10 in all, across heads (`MAX_PREVIEW_CHECKS_PER_TICKET`); past that a report starts nothing.
- **Per head:** at most 3 (`PREVIEW_CHECKS_PER_HEAD`); the next report flags the ticket once (Needs-you "Preview checks are used up for this PR head", action: open the PR). A new push clears it.
- **Failure:** not retried and not flagged; the ticket comment says why, and the next push asks again.
- **Verdict:** checked against the ticket (`previewCheckVerdictFor`) and kept on the run (`previewVerdict`), its summary in the ticket comment; a rejected one fails the run. The PR table and ticket comment come with AI-880.

**How to use:** nothing to press. To turn it on for a project: Andy's kept steps in runbook [`preview-check.md`](../runbooks/preview-check.md), then set `GCP_PREVIEW_CHECK_SA` on the repo last. By hand: "follow platform/procedures/preview-check.md for this URL and these tickets".
