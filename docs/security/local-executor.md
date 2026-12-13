# Threat model: Local executor

**Removed from the control plane (AI-767, ADR-0294):** no route accepts a runner secret or per-run token, so no task runs on the Mac and nothing below is reachable. AI-830 deletes the runner app and this file. Kept for history.

The runner on Andy's Mac (`apps/local-runner`, ADR-0089, ADR-0098, ADR-0122). Risk: [R-AI-44](risks/R-AI-44.md). Control-plane entry points (claim, callbacks, `POST /github/token`): [entry-points-and-credentials.md](entry-points-and-credentials.md).

## Processes and what each can reach

Every process below runs as the runner's macOS user (`ai-runner`) under a Seatbelt profile the runner writes for each task. The base rule denies file contents and writes under `/Users`, the runner user's home and the runner's directory; each profile reopens only what is listed.

| Process                                   | Reads                                                                | Writes                                     | Network            | Credentials it holds                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------- |
| Runner                                    | Everything it owns                                                   | Its directory                              | Control plane, git | Runner secret (Keychain, memory), per-run token, push token (memory only)                                      |
| Agent, refine or plan                     | Checkout, settings file, Claude Code's own files                     | Claude Code's own files                    | HTTPS, DNS only    | The runner user's Claude login                                                                                 |
| Agent, build                              | Settings file, the repo's cache (git reads), Claude Code's own files | Its checkout, its own `/tmp/agent/<runId>` | HTTPS, DNS only    | The runner user's Claude login; Bash only in Claude Code's sandbox, checked before each build (one Haiku call) |
| Platform child (settings, prompt, report) | Platform checkout, checkout, agent stream                            | Nothing                                    | Off; no Keychain   | None                                                                                                           |
| Install child (build, `pnpm-lock.yaml`)   | pnpm                                                                 | Checkout, its own store and home           | On; no Keychain    | None; scripts and pnpmfile off                                                                                 |
| Publish child (build with a change)       | Platform checkout, the patch, its credential file                    | Its fresh worktree, the repo's cache       | On; no Keychain    | Push token (stdin; to git as a mode-600 file in the work directory, never in an environment)                   |

## The push token (ADR-0122)

- Asked for only after the build agent exited and its change was collected, with the run's per-run token. The control plane grants it once per run, only while the run is `running`, only to the runner that claimed it, for the run's project repo; a second request is `403`.
- The publish child runs the platform's own `scripts/executor-publish.mjs` `publish()` unchanged: path and protected-path rules, symlinks and submodules refused, 200 files, `agent/<KEY>/<runId>` branch, never forced, PR as the App bot. A refused change pushes nothing and fails the run.
- Never logged, stored or reported: the harness drops `::add-mask::` lines and strips the token from every line and error it passes back; the runner checks the child's answer's shape.

## Residual risk

- The pre-agent network check (AI-278) proves a non-HTTPS request is refused and that an allowed command runs under the same profile (`curl --version`); a probe that times out or can't run fails it. It doesn't prove HTTPS and DNS still work: that needs internet on every check, and a broken API path shows as a failed agent task.
- One push token per run is read-then-write: two requests in the same instant could both pass, and only the claiming runner can send them.
- A 1-hour App token for one repo is on the Mac during publish: agent branches and PRs on that repo, never `main` (ruleset).
- A process the build agent leaves behind can outlive it during publish. It keeps the agent's profile, so it can't read the work directory, where git's credential file lives for the push. It can read other same-user processes' environments (Seatbelt can't deny that), which is why no process gets the token in its environment.
- Platform code from `main` runs in the platform and publish children (ADR-0098); the publish child holds the push token, as the Actions publish job does.
- Whether Claude Code's sandbox starts inside Seatbelt is unproven. If not, the pre-agent Bash check fails and no local build runs (ADR-0122).

## Manual live checks (Andy, before builds go local)

1. A `local` build of a small ticket opens `agent/<KEY>/<runId>` as the App bot; the runner's log has no token.
2. Cloud Logging shows `push token granted` once for that run (with its `runnerId`); no `second push token request` warning.
3. The runner's log for that build says "Bash sandbox check passed" (nesting works). If the task fails with "the check command didn't run in Bash", nesting doesn't: ADR-0122's open question.
4. A build that edits `.github/` fails with "protected" and pushes nothing.

**Runners over MCP:** `list_runners` and `revoke_runner` were removed (AI-767); risks [R-AI-294](risks/R-AI-294.md) and [R-AI-351](risks/R-AI-351.md) are closed.
