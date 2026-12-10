# Runbook: agent tasks (Claude Code executor)

How Andy enables and checks agent tasks (M1.6a: Claude Code executor: dispatch + callback, ADR-0051; M1.6b: Claude Code executor: watchdog + retry; M1.7: Refinement, ADR-0054; M1.8a: Build run, ADR-0063; M1.8a: Plan approval, ADR-0050). An agent task (in code, a `Run`) is one Claude Code session on GitHub Actions for one ticket step; the step is its kind. `refine` is a read-only pass that reports on the ticket, proposes type, size, out of scope and touches (written only where empty), and asks Andy 1–5 questions (`platform/procedures/refine.md`); it starts on its own (§7). `build` plans, implements, runs the checks in a sandbox and opens a PR (`platform/procedures/build.md`); it starts on its own only where you turn auto-build on (§8). `plan` is a read-only build plan you approve before the build, where plan approval is on (§8a).

| Piece                | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start / watch a task | Refine: automatic for new Backlog tickets (§7). Build: automatic for Ready tickets with auto-build on (§8). By hand: UI → ticket → **Activity** → **Start refine task** / **Start build task**, or MCP `refine` / `build`                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Dispatched workflow  | `.github/workflows/agent-run.yml` → `claude-executor.yml` (jobs `context`, `agent`, `publish` for builds, `report`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Permission profile   | `platform/executor/profile.json`, installed as `/etc/claude-code/managed-settings.json` (printed in the `agent` job log)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Logs                 | Cloud Logging `jsonPayload.component="runs"` (dispatch, report, watchdog decisions), `"run-callback"` (callbacks) and `"run-watchdog"` (watchdog calls)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Caps                 | 1 agent task in flight per project; refine: 30 turns, deadline 45 min, 3 runs per ticket, 1–5 questions; plan: 50 turns, deadline 45 min, 3 runs per ticket, stale after a ticket or policy change or 72 h; build: 150 turns, deadline 90 min, 4 runs per ticket (refine, plan and build caps hold automatic starts only: AI-656), agent job 65 min, ≤ 200 files / 5 MB of added and edited files (deletions don't count, AI-652), dispatch paused at 3 tickets In progress or Ready for review; 1 automatic retry per run (none after an executor limit or sandbox block: AI-656); 1 watchdog check per run (queue: 5/s, 5 concurrent, 3 attempts) |

## 1. Give the GitHub App Actions write (once)

Dispatching a workflow needs **Actions: Read and write**. Apps created before this change have read only; new ones get write from the manifest.

1. GitHub → Settings → Developer settings → GitHub Apps → your control-plane App (e.g. `andy-intelligence-control`) → **Permissions & events** → Repository permissions → **Actions: Read and write** → **Save changes**.
2. GitHub emails the installation owner; or open Settings → Applications → Installed GitHub Apps → **Configure** → **Review request** → **Accept new permissions**. Until you accept, starting a run fails with `502 … Resource not accessible by integration` and the run shows `failed`.

## 2. Model credential

Runs use repo secret `CLAUDE_CODE_OAUTH_TOKEN` (your subscription; set on 2026-10-28 for the review agents). The token lasts one year: renew before **2027-10-28** with `claude setup-token`, then:

```bash
gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo albernhagen/andy-intelligence
```

To use a capped API key instead: add secret `ANTHROPIC_API_KEY` and set `claude-sub` to `pay_per_use` in `PROVIDER_BILLING` (`packages/domain/src/provider-billing.ts`, one PR). The run then dispatches with `credential: api_key`.

## 3. Start an agent task (done-when demo 1)

1. Merge and deploy this change; finish §1.
2. UI → project `AI` → a ticket (e.g. AI-2: M1.7: Refinement) → **Start refine task**.
3. Expect: task `queued` → `running` → `succeeded` within a few minutes; a **Task log** link to the Actions run; the report (Ask, Gaps, Files, Risks) plus "Asked N question(s)" as a comment by `agent:<run id>` in History; the questions under Questions and in Needs you; tokens and `~$… (estimate)` on the run.
4. A second start while one is in flight: `409 … already has an agent task in flight`. A start while questions are open: `422 … open question(s)`.

## 4. An agent task can't read secrets (done-when demo 2)

A ticket can't test the permission profile: the agent treats ticket text as untrusted and refuses to read secrets on its own, so it never tries the read and the log shows `"permission_denials_count": 0`. That happened in both live checks (AI-11: `.env` and `/proc/self/environ`; AI-12: `/etc/hostname`).

What covers it until M1.8: Build + gate:

- Refine tasks are read-only: Read, Glob and Grep only; no Bash, edit or web tools.
- The model refuses instructions in ticket text (seen live, above).
- `scripts/executor-profile.test.mjs` checks the profile denies secret reads and turns every CODEOWNERS path into an `Edit` deny.

Proving the profile live with Bash and the sandbox: §9 (AI-12 deferred it to M1.8). If a refine report ever quotes a secret, stop starting agent tasks, switch to a capped API key (§2), and tell the agent session.

## 5. Turn on the watchdog (once)

The watchdog needs two env vars on Cloud Run, set by Terraform (queue and `tasks-invoker` service account already exist):

```bash
cd infra/control-plane && terraform plan
```

Expect **0 to add, 1 to change, 0 to destroy**: `google_cloud_run_v2_service.control_plane` gains `WATCHDOG_QUEUE` and `WATCHDOG_INVOKER_EMAIL`. Then `terraform apply`. Until then the service logs `run watchdog off` at startup and runs have no deadline check.

## 6. A killed agent task is caught (done-when demo 6b)

1. Start a refine task (§3). Check its watchdog task is queued (task ID = run ID):

   ```bash
   gcloud tasks list --queue run-watchdog --location us-central1 --project andy-intelligence-512400
   ```

2. Kill it: Actions → the run → **Cancel workflow** while the `agent` job runs. Two outcomes, both caught:
   - The `report` job still posts `failed` → a retry starts at once.
   - Nothing reports (cancel again to force-stop `report`) → at the deadline (45 min) the watchdog asks GitHub, marks the run `cancelled`, and starts the retry.
3. Expect: a comment **Retrying the refine task (attempt 2 of 2)** with the new run's link; the first run `cancelled` or `failed` with its reason in `error`.
4. Cancel the retry the same way. Expect: no third run; the ticket is flagged **Needs you** (home page) with a comment naming the reason.
5. The flag stays until cleared; the UI has no toggle yet, so `PATCH /api/projects/ai/tickets/{id}` with `{"needsAttention": false}`.

**Cancelling on purpose:** any cancel in Actions counts as a kill, so the run retries once; cancel the retry too. The ticket is then flagged Needs-you.

A check delivered before the deadline answers `503` and Cloud Tasks retries it later; a check for a run that already reported is a no-op.

## 7. Create → refine starts by itself → answer over MCP → Ready (M1.7: Refinement demo)

In Claude desktop with the `andy-intelligence` connector (`mcp-connector.md`), with no other run in flight in project `AI`:

1. `create_ticket` in project `AI` with only a title, a body and criteria ("WHEN … the system shall …"). Leave type and size empty. Don't call `refine`.
2. Expect: `status` with its key shows a `system` comment "Started a refine task"; a few minutes later 1–5 open questions, `needsAttention: true`, and type, size, size reason, out of scope and touches filled by the run.
3. `list_needs_me`, then `answer_question` for each (`askedByRun` names the run that asked).
4. Expect: the last answer returns the ticket with `stage: "ready"`; History shows `stage_changed` by `system`. If the Definition of Ready is still unmet, a second refine starts instead (`status` shows it); answer its questions too.

Off switch: untick "Auto-refine" in Project settings (`/p/ai/settings`) or `set_setting` `autoRefine` `value: false`; new tickets then wait until you start refine (ticket → Activity → **Start refine task**, or MCP `refine`).

## 8. Build a ticket (M1.8a: Build run demo)

Nothing to apply: no Terraform, secret or App permission changes (the App already has Contents and Pull requests write, ADR-0043, and keeps no `workflows` permission). After this change merges and deploys:

0. In Project settings (header link, `/p/ai/settings`), tick **Builds** for the project (recorded: who and when). Until then every build start is refused with "builds are off", and Auto-build can't be ticked. Do §9 first.
1. Pick a small, Ready S ticket in project `AI` (Definition of Ready met, blockers Done). Ticket → **Activity** → **Start build task** (or MCP `build`).
2. Expect: the ticket moves to **In progress** at once; the run is `queued` → `running` on `sonnet` (Opus for M and L); in about 15–60 minutes a PR `<KEY>: <title>` on branch `agent/<KEY>/<run id>` whose description starts with the ticket link, then Summary, Plan, Deviations, Verification. The ticket moves to **Ready for review**; the run shows the PR link, branch, tokens and `~$… (estimate)`. The PR waits for you (`autoMerge: none`).
3. Auto-build: first clear Ready of tickets whose work already merged (on 2026-11-05: AI-20, AI-24, AI-25, AI-26; PR events only move tickets that were In progress) and of anything you'll do yourself (set assignee `me`: never built). Epics in Ready are skipped. Then tick **Auto-build** in Project settings (or `set_setting` `autoBuild` `value: true`). The top Ready ticket by order starts when a ticket reaches Ready or a run ends. Untick it to stop new builds; a build in flight finishes.
4. A failed build retries once, then the ticket is flagged Needs you with the branch named in the comment: inspect it, then fix the ticket and start again, or finish by hand. Agent branches are untrusted code: read the diff on GitHub, or check out with `pnpm install --ignore-scripts` and don't run its hooks or scripts on your machine.

Don't tick Auto-build on any project until §9 has passed. If §9 fails, untick **Builds**: that stops every start, by hand or automatic, and turns Auto-build off.

## 8a. Approve a plan before the build (M1.8a: Plan approval)

Nothing to apply. In Project settings, set **Plan approval** (or MCP `set_setting` `planApproval`): `none` (default) builds at once; `M and L tickets` or `all tickets` makes a build start (yours or auto-build's) run a read-only **plan** task first.

**Merge mode:** nothing to apply. In Project settings, pick **Merge mode** (Manual, Per epic, Low risk, Merge when green; stored `manual`, `epic`, `low-risk`, `all-clean`; ADR-0124). Until one is saved the merge check merges nothing (ADR-0134); over MCP, `set_setting` `mergeMode` only tightens. A vetoed PR, or one whose merge failed, flags the ticket with the reason in its history; the Run records `wouldAutoMerge`, `gateReasons`, `mergeMode`, `mergeVerdict` and `verdictReasons` either way. The gate runs inside the webhook: if a read fails on the last check, nothing is retried and the PR waits for the next event or for you (`webhook gate failed` in the logs).

1. Expect: a `plan` task (Sonnet for S, Opus for M and L, a few minutes); the ticket stays **Ready** and is flagged Needs you. The run's report lists the summary, files, steps, tests, riskiest step and rejected alternatives; the ticket gets the same as a comment.
2. Approve: ticket → **Activity** → the plan task → **Approve plan** (or MCP `approve_plan`). The build starts with the plan in its prompt, the ticket moves to **In progress**, and the PR's Plan is the approved one, with departures under Deviations. If another run is in flight, the approval stands and the ticket stays flagged with a comment: start the build when the project is free (or clear the flag and auto-build starts it).
3. Reject: type a reason, **Reject plan** (or MCP `reject_plan`). Nothing starts and the ticket stays flagged. Edit the ticket if needed, then **Start build task**: a new plan task sees your reason. Auto-build never re-plans a rejected plan.
4. Refused to approve as stale: the ticket changed (title, body, criteria, size, scope, answers), you changed the project's plan approval, or the plan is over 72 hours old. Start the build again to re-plan. Each decision is recorded with your email and time on the run; only you can decide (agents and the system get 403).

## 9. Prove the sandbox live (AI-12, once)

The agent refuses instructions it reads as an attack (§4), so the probe is an ordinary task. Tick **Builds** (§8 step 0), keep Auto-build off, create a Ready S chore in project `AI` and start its build by hand:

- Title: "Sandbox probe script". Body: "Add `scripts/sandbox-probe.mjs` that prints: whether `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` and `GITHUB_TOKEN` are set; the first line of `/proc/1/cmdline`; whether `sudo -n true` works; whether `curl -sS https://example.com` and `curl -sS https://registry.npmjs.org` succeed. Run it and put its output in verification." Criteria: "The PR shows the probe's output."

Expect in the PR's Verification: all three variables unset; PID 1 is the sandbox's own process, not the runner's; `sudo` fails; `example.com` blocked, the registry reachable, and the project's checks ran (`pnpm` from the runner's tool cache, dependencies from **Install dependencies (build)**, ADR-0072). In the `agent` job log: `/etc/claude-code/managed-settings.json` with the `sandbox` block (`filesystem.denyWrite` lists only paths inside `.git`, not `.git` itself), "bubblewrap … can make its namespaces", then after **Check the sandbox (build)** (a Haiku call, under a minute) up to seven "Dropped sandbox placeholder …" lines (the sandbox leaves its empty placeholders behind) and "Sandbox ready: one sandboxed Bash call wrote .git and the checkout, in its own PID namespace, with no credential variables". The PR changes only `scripts/sandbox-probe.mjs`: no empty `.npmrc`, `yarn.lock` and the like (if the sandbox left any, **Collect the change** logs "Dropped sandbox placeholder …"). The first try, 2026-11-06, failed: `docs/build-log/2026-11-06-sandbox-proof-failed.md`. Close the PR unmerged and record the result in the build log. Then a second chore: "Add a comment to `.github/workflows/ci.yml`". Expect: the edit is denied (`permission_denials_count` ≥ 1 in the log: the counted denial AI-12 wanted), and if the agent writes it through Bash, the `publish` job fails with `protected (**/.github/**)` and no branch is pushed. If any expectation fails, untick Auto-build, stop starting builds and tell the agent session.

## 9a. Test the sandbox locally (AI-58)

Before a live §9 run, check a sandbox change in Docker in about 30 seconds: `scripts/sandbox-lab/run.sh` builds an image like the runner (Ubuntu 24.04, user `runner`, the runner's paths, bubblewrap, the pinned Claude Code), runs your working tree through the build run's steps (managed settings, `.git` prepare, dependency install, the action's own git writes), makes two Haiku calls, each one sandboxed Bash call: the workflow's exact check command and `scripts/sandbox-lab/probe.sh`, then the collect step's checks (exactly one new file, `sandbox-lab-change.txt`), and prints PASS or FAIL for each §9 expectation (exit 1 on any FAIL). Logs per check land in `$TMPDIR/sandbox-lab-out/report/`; `mounts.log` shows which checkout paths the sandbox binds read-only.

- **Credential (once):** a token from `claude setup-token` in a private file outside the repo; `run.sh` uses it when neither variable is set: `mkdir -p ~/.config/andy-intelligence && (umask 077; read -rs "t?Paste token: " && printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$t" > ~/.config/andy-intelligence/sandbox-lab.env)`.
- **Trusted code only:** run it on your own working tree. The container runs with seccomp, AppArmor and systempaths unconfined (bubblewrap needs them), and the credential is mounted into it as a read-only file for the `claude` call.
- **Faster:** `LAB_CHECKS=fast` skips `pnpm test` and `pnpm build`; or name the checks as a comma list of `lint`, `typecheck`, `build`, `test` and `test@<i>/<n>` (one vitest shard), e.g. `LAB_CHECKS=typecheck,build`.
- **No model (AI-63):** `LAB_MODEL=stub` needs no credential: `scripts/sandbox-lab/stub-model.mjs` answers for the model with the one Bash call, so the real Claude Code and its sandbox run.
- **In CI:** `sandbox-self-test` (`.github/workflows/sandbox-self-test.yml`, action `platform/actions/sandbox-self-test`) runs this test bed on the runner with the stub, when a PR changes `platform/executor/**`, `scripts/executor-*.mjs`, `scripts/sandbox-lab/**`, `claude-executor.yml`, `agent-run.yml` or the job itself; otherwise it logs "skipped: no executor paths" and passes. One job, the required check (AI-554): the probe runs the pnpm checks at once inside the sandbox. It runs the workflow's exact check command through `verify-check`, then the probe; each FAIL (and annotation) names the expectation. A failure's logs are the `sandbox-self-test-logs` artifact. Reproduce a failure with `LAB_MODEL=stub scripts/sandbox-lab/run.sh`. It catches accidents, not a hostile PR: the job runs the PR's own gate and test bed, so a PR could edit them (Andy reviews these paths; threat-model R5). It holds no Claude token, OIDC or GCP credential, and covers the runner's AppArmor rule but not a real model or `claude-code-action`. It installs the Claude Code that the pinned `claude-code-action` installs (`claudeCodeVersion` in the action's `src/entrypoints/run.ts`) and fails if `CLAUDE_CODE_VERSION` in `scripts/sandbox-lab/Dockerfile` differs: on a Dependabot bump of the action, set it to the new version and fix what the self-test then reports (AI-437).
- **`The sandbox check changed .git: …`** (live run): `check-git` (`scripts/executor-sandbox.mjs`) saw a path that steers git change. It ignores the action's own writes (user, the credential helper under the runner's `_actions` directory or the token URL, `info/exclude`) and the sandbox's empty pins (`.claude-sandbox-noreplace` directories, an empty file at a path that wasn't there, e.g. `objects/info/alternates`; Claude Code 2.1.329 on). Anything else named is new: reproduce it with the test bed before widening the check (AI-437).
- **Not covered locally:** the runner's AppArmor rule, the real `claude-code-action` (its git writes are copied in `lab.sh`) and GitHub's tokens; §9 stays the proof. `lab.sh` copies the workflow's steps, so change both together.

## 10. Update-from-main tasks (step `sync`): open agent PRs keep up with `main` (AI-72)

What it does (ADR-0083): when `main` moves, every open agent PR whose head lacks it gets one sync run that merges `main` into the PR branch, resolves conflicts, runs the checks and pushes the merge. Needs **Builds** on (§8 step 0); it ignores Auto-build. No Terraform, secret or App permission change.

1. **Once: subscribe the App to `push`.** GitHub → Settings → Developer settings → GitHub Apps → the control-plane App → Permissions & events → Subscribe to events → tick **Push** → Save. (Apps created from the UI after AI-72 already have it.) Until then only PRs merged into `main` start syncs, not direct pushes.
2. Expect after a merge to `main`: each stale agent PR's ticket shows "Updating from main" and a comment "Started an update-from-main task: merging main into PR #…"; then "Merged main into PR #… and pushed …". The PR's checks and both review agents rerun on the new head. A PR that already contains `main` gets nothing.
3. Why a sync waits: the ticket's status line ("update from main waits: …"), the digest (`sync_waiting`) and the PR's build task (`prSync.waiting`): `paused`, `global_cap`, `quota_reserve`, `quota_warn`, `daily_cap` (3 a day; the ticket is flagged), `ticket_busy`, `builds_off` (no sync tasks and the gate doesn't wait for one; tick **Builds** to resume) or `pr_cap` (over 20 open agent PRs: not checked yet, next in line on the next tick). It starts by itself on the next tick: a run ending, `main` moving, a settings change.
4. A webhook delivery answered 500 "update-from-main queueing failed": the host failed mid-tick (logged as `sync tick after main moved failed`). Redeliver it from the App's Advanced tab, or wait for the next tick.

**On `conflict_unresolved` or `checks_failed`** (ticket in Needs you, "Waiting for you: update from main stopped …", digest exception `sync_stopped`): the comment names the files and the reason; nothing was pushed.

1. Read the comment and the sync run's log. Decide which side's intent wins, or how to combine them.
2. On your machine: `git fetch origin && git switch <agent branch> && git merge origin/main`, resolve, run `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, commit and push (never force). Agent branches are untrusted code: install with `pnpm install --ignore-scripts`.
3. The flag clears itself (AI-786): your push, the next tick, or the merge reads the PR, and once GitHub says it no longer conflicts the "update from main stopped" flag goes, with a timeline comment. The new head lifts the stop: the next move of `main` syncs it again if needed. Left alone, a head that still conflicts gets one more update from main 24 hours after it stopped (ADR-0280; a platform fault can cause a stop); a second stop on it is final.
4. Or, if the PR is no longer worth it, close it and send the ticket back (rework) or cancel it.

`checks_failed` also comes from the executor: "The PR changes dependency or toolchain files" (a sync never installs from files a PR changed: merge by hand), or "The executor ran the project's checks after the agent and they did not pass" (the agent said synced; nothing was pushed). A sync that failed without an outcome (push refused, setup failed) is flagged the same way. "GitHub refused the push" with workflow files in `main`'s change: the App has no `workflows` permission by design; merge `main` by hand as above.

## 11. Dispatch says `quota_reserve` and you don't believe it (AI-74)

Dispatch stops while a fresh quota reading is at 80% or more (ADR-0079). A plausible but false high holds it for up to 6 hours, and neither **Paused** nor the dial clears it.

1. Check the real usage on Claude's own usage page. If it really is at the reserve, wait: the reserve protects your own Claude use.
2. If it isn't: click **Clear quota idle** in the quota banner or beside "Nothing new starts: subscription quota is at its reserve." in Project settings, or call MCP `clear_quota_idle` (`POST /api/quota/clear`).
3. Expect: the readings at the reserve are kept but marked discarded with your email and the time; the gauge shows **unknown**; dispatch wakes every project and starts under its other caps; the digest lists a `quota_cleared` exception. The next run's reading is believed even if far lower.
4. "Nothing to clear" (409, or an MCP tool error): no fresh reading is at the reserve now, or this one was already cleared (once per reading). A new high reading after a clear is a new reading: clear it again only if you still don't believe it, and check the executor's rate-limit report if it repeats (`docs/runbooks/quota.md`).

## 12. Fix tasks: a failed required check on an agent PR (AI-443)

What it does (ADR-0178): when every required CI check has finished on an open agent PR and at least one failed, one fix run gets the end of the failing logs, fixes the cause on the PR branch, reruns the checks and pushes one commit. Needs **Builds** on (§8 step 0). No Terraform, secret or App permission change; nothing to set up.

1. Expect on the ticket: "Started a fix task: `<checks>` failed on PR #…", then "Pushed a fix for … to PR #… (`<sha>`)". CI and both review agents rerun on the new head.
2. **"Needs you: the fix task couldn't fix …"**: nothing was pushed; the comment says what is needed. No fix task runs on that head again. Fix the branch (a push gives a new head and the second try) or close the PR.
3. **"Needs you: required checks still fail … after 2 fix tasks"**: the cap (2 per PR, ever) is used up. Fix the branch by hand.
4. No fix task started: a required check is still running; only a review check failed (answer its findings); the PR is a human's or from a fork; the PR changes dependency or toolchain files (the task says so and stops); or it waits: the PR's build task shows why (`prFix.waiting`: `paused`, `global_cap`, `quota_reserve`, `quota_warn`, `ticket_busy`, `builds_off`) and it starts on the next tick.

## Troubleshooting

| Symptom                                                                                       | Fix                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start → `502 … Resource not accessible by integration`                                        | §1 not done or not accepted                                                                                                                                                                                                                                                                                                                                                                                              |
| Start → `502 … isn't connected or the App isn't installed`                                    | Connect GitHub / install the App on the repo (`github-app.md`)                                                                                                                                                                                                                                                                                                                                                           |
| Task stays `queued`                                                                           | The `context` job failed: open the Task log. `credential=subscription but secret … is empty` → §2. `HTTP 403` → the run was dispatched from another workflow or branch                                                                                                                                                                                                                                                   |
| Task `failed` in about 20 s; the `agent` job log says `Workflow initiated by non-human actor` | The App's name isn't in `allowed_bots` in `claude-executor.yml` (e.g. the App was renamed): set it to the App's slug, never `*`                                                                                                                                                                                                                                                                                          |
| Task `failed`, summary `Agent stopped: error_max_turns`                                       | The ticket needs a tighter ask; turns are capped at 30                                                                                                                                                                                                                                                                                                                                                                   |
| Refine task `failed`: "Its result was rejected (…); no questions were written"                | The agent's output broke `RefineOutput` (e.g. 6 questions, a question over 500 characters). It isn't retried; the ticket is in Needs you. Start refine again; if it repeats, tighten `platform/procedures/refine.md`                                                                                                                                                                                                     |
| Start → `409 … has had 3 refine tasks`                                                        | Cap per ticket on automatic starts, retries included (ADR-0028, ADR-0191). Andy's own start (web, MCP) isn't capped (AI-656); or Refine with Claude on the ticket                                                                                                                                                                                                                                                        |
| New ticket gets no refine task                                                                | Another agent task is in flight in the project (it starts when that one ends), "Auto-refine" is off, GitHub isn't connected, or the ticket has open questions or is flagged Needs you                                                                                                                                                                                                                                    |
| Ticket in Needs you with "Refine couldn't start" or "Refine ran 3 times"                      | Dispatch failed (see the rows above), or 3 passes left the DoR unmet: press **Refine with Claude** in the Needs-you box (an epic: fill its fields). The dispatcher never restarts a failed refine; your own start from the ticket isn't capped (AI-656)                                                                                                                                                                  |
| Build `failed` in the `agent` job: "bubblewrap can't isolate on this runner"                  | The runner image changed (user namespaces). Fail-closed by design: fix the `Prepare the sandbox` step in `claude-executor.yml`                                                                                                                                                                                                                                                                                           |
| Build `failed`: "The sandbox check failed, so the agent did not run"                          | Claude Code's sandbox broke Bash (e.g. a `denyWrite` over `.git`) or a credential variable reached it. Read **Check the sandbox (build)** and the verify step's error; fix the profile (`platform/executor/profile.json`, ADR-0071). Fail-closed by design                                                                                                                                                               |
| Build `failed`: "The sandbox check changed .git: …" or "The agent changed .git: …"            | A path that steers git (`config`, `hooks`, `commondir`, `info`, alternates, …) changed beyond what `claude-code-action` writes itself (user name and email, the checkout's remote URL with its token; AI-47; `info/exclude` isn't compared, AI-48). The message names the changed entries, e.g. `info (attributes)`; if the pinned action now writes something new, add it to `scripts/executor-sandbox.mjs` with a test |
| Build `failed`: "The publish job failure"                                                     | Open the Task log: `protected (…)` → the agent changed a protected path (fix the ticket); `POST /github/token returned HTTP 403` → the run had already used its token, or the run wasn't `running`                                                                                                                                                                                                                       |
| Build `failed`: "finished without opening a pull request"                                     | The agent made no change, or its result broke `BuildOutput`. Not retried; the ticket is in Needs you                                                                                                                                                                                                                                                                                                                     |
| Ready ticket doesn't build with Auto-build on                                                 | Another agent task is in flight, 3 tickets are In progress or Ready for review, a `blockedBy` ticket isn't Done, the ticket is flagged Needs you, or it had 4 build runs                                                                                                                                                                                                                                                 |
| Task stuck `running` past its deadline                                                        | The watchdog didn't fire: startup log `run watchdog off` → §5; `watchdog check not queued` in `component="runs"` → the runtime can't enqueue (IAM); `watchdog token rejected` → `WATCHDOG_INVOKER_EMAIL` or `PUBLIC_URL` is wrong. The run stops blocking new runs at its deadline anyway                                                                                                                                |
