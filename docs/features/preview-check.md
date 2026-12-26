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
- **Failure:** not retried; the ticket comment says why, and the next push asks again. On a draft agent PR it also flags the ticket (below).
- **Verdict:** checked against the ticket (`previewCheckVerdictFor`) and kept on the run (`previewVerdict`), a rejected one fails the run.

**Where the results show (AI-880).** An accepted verdict (`showPreviewVerdict`, `packages/domain/src/preview-check-table.ts`):

- **PR:** a "Preview check" table in the description, one row per criterion (ticket, criterion, pass, fail or skipped, and what the agent saw: evidence, screenshot captions or the skip reason), between its own markers. A newer head's check replaces it; text outside the markers stays (an orphan start marker, left by an edit, is dropped). It is written only while the PR's head is still the one checked, so an older head's late verdict never replaces a newer one, and never past 60,000 characters.
- **Ticket:** the same table as one comment, marked model-written, only while the PR is still at the checked head and only when a criterion's result differs from the last results posted on the ticket, so repeat pushes don't fill it.
- **Screenshots (AI-1139):** the table names them by caption and links the PR's Artifacts tab and the task's log. When the Agent run ends, the baseline's `preview-shots.yml` publishes the PNGs as the PR's `preview-check` pull request artifact tied to the checked commit, one section per screenshot with its ticket, criterion and caption (`scripts/preview-shots-report.mjs`); a newer head's check replaces it. A PR that moved on, closed or comes from a fork gets nothing. Only users with GitHub's PR Artifacts preview see the tab.
- **Untrusted:** every model-written piece is escaped (`cell`): no table breaks, mentions, issue references, links or HTML.

**How to use:** nothing to press. To turn it on for a project: Andy's steps in runbook [`preview-check.md`](../runbooks/preview-check.md): apply the identity, create the `preview-check` environment, set `GCP_PREVIEW_SERVICE_URL` and then `GCP_PREVIEW_CHECK_SA` (or the `GCP_DEV_` ones). By hand: "follow platform/procedures/preview-check.md for this URL and these tickets".

**Draft until the check passes (AI-881).** Under all-clean the merge queue merges any clean non-draft PR, so on a project with previews the check's proof comes first:

- **Draft:** the build's PR opens as draft when the repo has `<prefix>PREVIEW_SERVICE` and `<prefix>PREVIEW_CHECK_SA` (AI-1171: the publish step's `PREVIEWS`). A change only to what `preview.yml` skips (`docs/`, `infra/`, Markdown; `PREVIEW_IGNORED_GLOBS`) opens ready, since no check would come. As a backstop, a preview report that starts or holds a check turns a non-draft agent PR into a draft (`setPullRequestDraft`, GitHub's GraphQL draft mutations).
- **Ready:** an accepted verdict that fails no criterion (every one passed or was skipped) marks the PR ready for review, only while it is open at the checked head.
- **Fail:** the PR stays draft and the fix dispatcher queues a fix with the failed criteria ([`fix-tasks.md`](fix-tasks.md)), sharing the 2-fix cap; past it the ticket is flagged Needs-you with the criteria.
- **No verdict:** a check task that fails, times out or has its result rejected flags the ticket Needs-you (the PR would otherwise stay draft), unless a newer head was reported since.
- **Never started (AI-1172):** a check whose dispatch to the executor fails flags the ticket with the failed task's reason, its error and the PR. A queued check that a later scheduler pass skips (builds off, no usable route, the ticket's checks used up) flags it under the existing preview-checks-used-up reason, with a note saying it couldn't start and why (no new Needs-you reason). Both only while the PR is open, draft and at the checked head, the ticket still asks for that head and isn't flagged already; the next step is to re-run the preview deploy or push again. A cap that holds the start (slots, global cap, quota reserve, pause, GitHub's limit) keeps it queued, unflagged. A report for a new head clears these flags, and a failed preview-check task's flag, since the new head gets new checks.
- **Projects without previews:** no report arrives, so their PRs open and stay non-draft as before.
