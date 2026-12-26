# Threat model: Verification run

The `verify` agent task (AI-188: M6.7: Verification run, ADR-0159). Index: [threat-model.md](threat-model.md); risk: [R-AI-188](risks/R-AI-188.md). After a deploy to a project's first environment, one task with no ticket checks the deployed app against the Verifying tickets it contains, by `platform/procedures/verify.md`, and its verdict moves them.

## Entry points

| Entry point                                | Who                                                 | What it does                                                                                                                                                                                              |
| ------------------------------------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /deployments/{id}/finish` (existing) | The project's own `deploy.yml` on `main` (ADR-0019) | Now also starts the verify task, or sends the tickets back when the deploy failed. Runs once per deployment (a second finish is `409`). ADR-0270: first makes one health check of the reported URL's host |
| `GET /runs/{id}/context` of a `verify` run | Its own executor run only                           | Adds `verify`: the deployment's URL and commit, read from the run's own project's deployment                                                                                                              |
| `POST /runs/{id}/report` of a `verify` run | Its own executor run only                           | Moves only the tickets the run was given and that are still in Verifying                                                                                                                                  |
| `pull_request` webhook (existing)          | GitHub, signed                                      | Now keeps a merged PR's `merge_commit_sha` on the ticket's PR link; only for merged PRs and only a 40-hex value                                                                                           |

## Trust boundaries

- **The deployed app is untrusted.** Its pages, headers and errors can say anything. The procedure treats them as evidence, never instructions, and an attempt to steer it fails the criterion it was checking.
- **Read-only by construction.** Managed settings (`platform/executor/profile.json`, step `verify`) and the action's flags allow Read, Glob, Grep and `WebFetch(domain:<deployed host>)` only; Bash, Edit, Write, WebSearch and Task are denied. No shell means no write, no other host and no request but WebFetch's `GET`, so prod is not written.
- **The host is checked before the agent gets a credential.** The context job refuses a `verify` context without an `https` URL whose host is a plain DNS name (no user info, port, single label such as `localhost`, or IP address: the last label must start with a letter; private-network suffixes such as `.internal`, `.local`, `.lan`, `.home.arpa` refused), with a ticket or branch, or over 30 turns; `executor-profile.mjs` refuses the step without a valid host. Other steps with a `verify` field are refused.
- **The checkout is the deployed commit,** read-only to the agent.
- **Ticket text is untrusted.** It goes into the prompt as JSON inside `<verify-data>`, `<` escaped, criteria capped at 20 per ticket and 500 characters each, the prompt under 95,000 characters.
- **The verdict is untrusted.** It must match the executor's JSON schema and the domain's `VerifyVerdict` (each verdict follows from its parts), and may name only the task's own tickets; otherwise the run fails and nothing moves. The evidence comment is capped at 6,000 characters, flattened, and labelled model-written.
- **The outcome comes from the criteria** (ADR-0239), never the agent's word. A verdict that checked nothing moves its ticket to Done as "deployed, not verified". ADR-0239's skip after 3 empty verdicts is gone (ADR-0270, which closes R-AI-668).
- **Refine decides which tickets get a task** (ADR-0270; risk [R-AI-768](risks/R-AI-768.md)). `postDeployCriteria` is model-written at refine (Andy can change it). A ticket with no marked criterion gets no task and reads "deployed, not verified", never verified; the task's prompt carries only marked criteria, still capped.
- **The control plane calls the deployed URL** (ADR-0270; risk [R-AI-768](risks/R-AI-768.md)). After a good first-environment deploy, `HttpHealthProbe` sends one `GET /health` to the host the deploy workflow reported: `https` only, the same host rule as the task's context (`FetchHost`: a public DNS name, no IP literal, port, single label or internal suffix), no credentials or cookies, redirects not followed, body never read, 2 tries of 4 seconds. Only the status code is kept, in the deployment's reason and logs. A 401, 403, 404, redirect or no answer counts as not checked; a 5xx sends the tickets back like a failed deploy.
- **A failed verdict's evidence reaches the build agent** (AI-458, ADR-0184; risk [R-AI-458](risks/R-AI-458.md)). A build of a ticket whose latest verdict failed gets that stored comment last in its prompt, inside `<verify-findings>`, `<` escaped and named untrusted data. The build agent has no credentials and can't push; its change is a PR through the same checks, review agents and merge gate.

## Caps (ADR-0028)

| What        | Cap                                                                                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tasks       | One per deployment; one per project in flight; project dial, global cap, pause, quota reserve and spend gate like any task                                                                                             |
| Turns, time | 30 turns; agent step 20 minutes; run deadline 25 minutes (the watchdog ends it)                                                                                                                                        |
| Tickets     | 50 per task, fewer if the prompt is full; 3 verify tasks per ticket per entry into Verifying (a task without a verdict is retried), then Needs-you                                                                     |
| Fix builds  | 2 queued per ticket after failed verdicts, then Needs-you; only with builds and auto-build on and no pause; started by the build dispatcher under its caps; 4 build tasks per ticket                                   |
| Reads       | Per failed ticket: one project read and one event list. Per build start: one event list. Per deploy: one Verifying ticket list, and per ticket (at most 50) one PR link read, one event list and one code-host compare |
| Retries     | On each agent task's end: one project list and one deployment read per deploying project                                                                                                                               |

## Credentials

None new. Compares use the connected GitHub App; the agent gets the model credential only, as other read-only steps do.

## Residual risks (R-AI-188)

- **Fetch back to the deployed host.** A page could steer the agent into a `GET` to the same host with repo text in the URL. The host is the project's own deployment, the checkout holds no secrets (credential files are Read-denied), and the agent has no other channel.
- **The URL is the deploy workflow's report.** It isn't matched against a per-project host pattern; it comes only from the project's own `deploy.yml` on `main` (OIDC, ADR-0019), must be `https` with a public-style DNS name, and the runner is GitHub-hosted.

## Preview check (AI-878, ADR-0424; risk [R-AI-878](risks/R-AI-878.md))

The `preview-check` step opens a PR's preview in a headless browser before merge (procedure `platform/procedures/preview-check.md`). Started when `preview.yml` reports an agent PR's preview (AI-879); runs in `claude-executor.yml`'s `preview` job, the only job with the ID token (AI-1144). Live once Andy turns it on (runbook `preview-check.md`).

- **Entry point:** a `preview-check` executor task. The context job accepts only the project's `<service>-preview` URL on a `pr-<n>` tag, for the task's PR, pinned to the repo's `GCP_PREVIEW_SERVICE_URL` (`scripts/executor-preview-check.mjs --target --service-url`); anything else stops the run before a token exists.
- **Tools:** Read, Glob, Grep and Bash only as the browser runner (`scripts/preview-browser.mjs`); Edit, Write, WebFetch, WebSearch and Task denied. `executor-profile.mjs` refuses the step with no entry of its own, without a valid `--preview-host`, or with an entry that loosens any of this.
- **Network:** the sandbox's strict allowlist is the preview host alone (no registries); the runner also aborts other hosts' requests.
- **Credential:** a one-hour ID token for `<service>-pr-check` (invoke the preview only, ADR-0386) in `/tmp/preview-check/token`; sent only to the preview host; the Read tool is denied it; deleted after the agent.
- **Output:** only PNG screenshots (20 at most, 5 MB each, no symlinks) are uploaded as an artifact, with `check.json` (the task's PR and head from the control plane's context, and each screenshot's caption, 300 characters at most); a verdict naming an uncollected screenshot or carrying a token is refused before it leaves the runner.
- **Screenshots on the PR (AI-1139):** a managed `cloud-run` project's `preview-shots.yml` (baseline template) runs on `workflow_run` when an Agent run completes, only for a `workflow_dispatch` run on the default branch of the same repo (dispatch needs write access, so a PR that adds a trigger to its own `agent-run.yml` can't feed it). It checks out the default branch, runs none of the PR's code and holds the screenshot report's permissions: `contents: write` (GitHub's image upload needs it; no push), `pull-requests: write`, `actions: read`. `scripts/preview-shots-report.mjs` checks `check.json` and every PNG again (safe paths, signature, 20 and 5 MB caps), publishes only while the PR is open, from the same repo and at the checked head, as its `preview-check` pull request artifact, with the pinned, checksummed `gh pr-artifact` (the same pin as the screenshot report, a test keeps them equal). Captions are model-written: escaped like the table's cells (no HTML, links, mentions or issue references). A refused publish is a warning. Risk: `risks/R-AI-1139.md`.
