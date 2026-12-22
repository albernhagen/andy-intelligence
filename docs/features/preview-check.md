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

**How to use:** nothing starts it yet: its profile entry and workflow job are kept paths Andy adds (runbook [`preview-check.md`](../runbooks/preview-check.md)), and a later ticket wires dispatch. By hand: "follow platform/procedures/preview-check.md for this URL and these tickets".
