# Agent checks

Each project names the commands its agent tasks run as its checks (AI-670, ADR-0240). None set: the checks detected from the repo's root files (AI-685, ADR-0446), else the default pnpm checks (`pnpm run --if-present lint`, `typecheck`, `test`, `build`).

**Detected checks:** at a build, sync or fix start, a project with none set has its default branch's root folder listed: `go.mod` gives `go vet ./...`, `go test ./...`, `go build ./...`; `pnpm-lock.yaml` or `package.json` gives the pnpm checks; both give Go first, then pnpm. The list is stored on the project and reused for a day (a failed read is logged, the default checks run, and the repo is read again after an hour). The prompt and the executor's check run use the same list.

**How it works:** the list is a project setting stored in the control plane. Build, fix and sync tasks are told to run the commands in order; before a sync or fix is pushed, the executor runs them itself in the build sandbox and pushes only if they pass.

**How to use:** Project settings → Defaults → **Agent checks**: one command per line (e.g. `go vet ./...`, `go test ./...`), **Save checks**; **Use the default checks** clears them. MCP: `set_setting` `checkCommands` (`value: []` for the default); `get_project_settings` shows `checkCommands`, `checksRun` and `checksSource` (`own`, `detected` or `default`). While none are saved, the settings row says "Detected from the repo" with the list. Owner only; each change is in Settings changes.

**Rules:** at most 8 commands, each up to 200 characters of letters, digits, spaces and `. _ / : = @ + , -`, one command each (no `;`, `|`, `&`, `$`, quotes, brackets or redirects). Need a pipe or env expansion? Put it in a script or package script and name that. A refused command says which line and why.

**Changed-file checks (AI-983):** on the default pnpm checks (none set, or detected as pnpm alone), build, fix and sync tasks run `node $TMPDIR/changed-checks.mjs` instead of the four commands, and so does the executor's own pass. It compares the checkout with the default branch (or the merge in progress) and runs lint first, then typecheck and build beside the tests:

- Lint: the root's `lint:changed` over the changed files when it has one (here: knip, generated files, then ESLint and Prettier on those files), else the full `lint`.
- Typecheck and build: only the changed packages and the packages that depend on them, when the root script runs `pnpm -r`; else the root's own.
- Tests: `vitest related` on the changed code files when the root `test` ends in `vitest run`; every test when a changed file is one tests may read from disk (YAML, JSON, a deleted file); for docs, only the test files that read files from disk and name docs.
- The full four: no base commit, or a root or install file changed. Never nothing.
- Not a change (AI-1355): the placeholders Claude Code's sandbox puts at protected paths the repo lacks (`.bash_profile`, `.vscode`, …): an untracked device, or an empty file the check can't read. Before AI-1355, `.bash_profile` alone sent every sandboxed run to the full four.

After self-review edits, `--since-last-pass` checks only what changed since the last pass. The executor runs the platform's own copy of the script, so a managed pnpm project gets it with no file of its own; `lint:changed` is optional. A domain change measured 2.1 minutes against 5.8 for the full four on the same machine. Risk: [R-AI-983](../security/risks/R-AI-983.md).

**Where it runs:** inside the build sandbox, offline (npm packages and Go modules come from the executor's install). CI's required checks still run the full suite and gate the merge.

**The executor's own pass (sync and fix):** the commands are written to `$TMPDIR/sync-checks.sh` and the check run's model runs only `bash $TMPDIR/sync-checks.sh`, so it can't drop or edit a part of a long line (AI-1355). The check run gets `$TMPDIR` as a working directory (`--add-dir`), since the profile blocks reads outside them; the step deletes any `.claude/` or `CLAUDE.md` the agent left there first (AI-1380). If it runs anything else, the reason quotes what it ran. If the checks fail, the reason keeps the start of their output and its last 297 characters, where the failing check and the summary naming it are (AI-1404). A failed run whose output has the changed-checks summary is the PR's ("the checks didn't all pass"), unless a tool's own error line shows the sandbox refused to let it read a file (`EACCES: permission denied, open ...`), which stays a platform stop that retries once (ADR-0674, AI-1406). Since tools word that error in their own way, changed-checks also tries each word of a failed step's permission-error lines (`EACCES`, `EPERM`, `permission denied`, `operation not permitted`) as a path in the checkout, opened without waiting on named pipes; when one can't be opened (`EACCES` or `EPERM`, as the sandbox's blocked files are), it adds `=== sandbox blocked: <step> (<path>)` after its summary. When every failed step has that line, the stop is the platform's ("the sandbox blocked a file the checks read"); a step that failed for another reason keeps it the PR's. Colour codes are stripped before either test (AI-1418). Its prompt asks for no exit code and says to add nothing to the command, since an appended `echo` fails the exact match (AI-1393). When a fix task's checks fail, nothing is pushed, but its patch stays in the run's `change-<run id>` artifact for 7 days, and the ticket comment names it and the Actions run.

## Browser tests (AI-1469)

Build, fix, update-from-main and integrator tasks can run the project's Playwright tests and look at the screens they change.

**How it works:** when the root `pnpm-lock.yaml` has `@playwright/test`, the executor installs the matching Chromium before the agent starts (`scripts/executor-browser.mjs`). The browser runs inside the build sandbox: it opens the app on `127.0.0.1` and no outside site. A build that changes a screen with browser tests lists the tests it ran in its verification.

**How to use:** nothing to set up. Tests must start their own server (Playwright's `webServer`) and use Chromium. A repo without Playwright downloads nothing.

**When the download fails:** the task goes on without a browser and names it as a blocker; CI still runs the browser tests.

## E2E command (AI-856)

Each project also names one end-to-end test command, which the integrator runs. **How to use:** Project settings → Defaults → **E2E command**, **Save e2e command**; MCP `set_setting` `e2eCommand` (`value: ""` clears it); `get_project_settings` shows `e2eCommand` and `e2eWarning`. Same rules as one check command. While it is empty the project shows the warning `e2e command missing` (settings row and `e2eWarning`). Owner only; each change is in Settings changes.
