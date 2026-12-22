# Agent checks

Each project names the commands its agent tasks run as its checks (AI-670, ADR-0240). None set: the checks detected from the repo's root files (AI-685, ADR-0446), else the default pnpm checks (`pnpm run --if-present lint`, `typecheck`, `test`, `build`).

**Detected checks:** at a build, sync or fix start, a project with none set has its default branch's root folder listed: `go.mod` gives `go vet ./...`, `go test ./...`, `go build ./...`; `pnpm-lock.yaml` or `package.json` gives the pnpm checks; both give Go first, then pnpm. The list is stored on the project and reused for a day (a failed read is logged, the default checks run, and the repo is read again after an hour). The prompt and the executor's check run use the same list.

**How it works:** the list is a project setting stored in the control plane. Build, fix and sync tasks are told to run the commands in order; before a sync or fix is pushed, the executor runs them itself in the build sandbox and pushes only if they pass.

**How to use:** Project settings → Defaults → **Agent checks**: one command per line (e.g. `go vet ./...`, `go test ./...`), **Save checks**; **Use the default checks** clears them. MCP: `set_setting` `checkCommands` (`value: []` for the default); `get_project_settings` shows `checkCommands`, `checksRun` and `checksSource` (`own`, `detected` or `default`). While none are saved, the settings row says "Detected from the repo" with the list. Owner only; each change is in Settings changes.

**Rules:** at most 8 commands, each up to 200 characters of letters, digits, spaces and `. _ / : = @ + , -`, one command each (no `;`, `|`, `&`, `$`, quotes, brackets or redirects). Need a pipe or env expansion? Put it in a script or package script and name that. A refused command says which line and why.

**Where it runs:** inside the build sandbox, offline (npm packages and Go modules come from the executor's install). CI's required checks still gate the merge.

## E2E command (AI-856)

Each project also names one end-to-end test command, which the integrator runs. **How to use:** Project settings → Defaults → **E2E command**, **Save e2e command**; MCP `set_setting` `e2eCommand` (`value: ""` clears it); `get_project_settings` shows `e2eCommand` and `e2eWarning`. Same rules as one check command. While it is empty the project shows the warning `e2e command missing` (settings row and `e2eWarning`). Owner only; each change is in Settings changes.
