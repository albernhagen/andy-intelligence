---
title: Each project names the checks its agent tasks run
status: proposed
date: 2026-12-08
amends: 0083 (sync runs), 0178 (fix runs)
---

# 0240 — Each project names the checks its agent tasks run

AI-670 (epic AI-667, harness audit finding 3). The build, fix and sync procedures told every project to run this repo's checks ("for this repo: `pnpm lint && …`"), and the executor's own check run before it pushes a sync or fix (ADR-0083, ADR-0178) was a fixed pnpm command. MEDI-12's tasks reported `pnpm context:check` missing in 3 of 3 runs; a managed Go project's `go build` and `go test` never ran in the executor's verification.

## Decision

| Topic    | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Setting  | `Project.checkCommands`: 0 to 8 commands, each 1 to 200 characters of letters, digits, spaces and `. _ / : = @ + , -`, starting with a letter or digit (`CheckCommand`, `packages/contracts`). Empty (the default, and every project stored before it): `DEFAULT_CHECK_COMMANDS`, the four `pnpm run --if-present` scripts the executor ran before. A project setting like the others: owner-only, logged in Settings changes, revertable. |
| Editing  | Web first: Project settings → Defaults → **Agent checks**, one command per line. MCP parity: `set_check_commands`; `get_project_settings` shows `checkCommands` and `checksRun`. An invalid command is refused with the rule it broke (400 / tool error), on both.                                                                                                                                                                         |
| Prompts  | Build, fix and sync prompts list the commands after the repository line, outside the untrusted ticket block. The procedures say "the commands the prompt lists" and no longer name this repo's.                                                                                                                                                                                                                                            |
| Executor | The run context (`GET /runs/{id}/context`) carries `checks` for build, sync and fix tasks, read from the project when the task starts. The executor checks the shape again (jq, then bash, same pattern and caps), joins the commands with `&&` and runs that one line through the sandboxed check run, as before (marker, nonce, exact-command log check). No `checks` (a control plane before this): the default pnpm scripts.           |
| Go       | The check run gets the same offline Go environment as the agent (ADR-0235).                                                                                                                                                                                                                                                                                                                                                                |

Rejected: free shell text (a `;` or `$()` would let a settings value change what the executor's check line does); a file in the managed repo (an agent's own change could then rewrite the checks that judge it).

## Consequences

- Managed projects set their own checks once (e.g. `go vet ./...`, `go test ./...`); every managed repo gets the executor change from the shared workflow, no repo change.
- The commands still run inside the build sandbox: a command can run any program with any arguments (env assignments such as `NODE_OPTIONS=` included), limited only by the sandbox itself: its network allowlist (the package registry), the credential scrub, and no write token. That is what the project's package scripts can already do there.
- A project whose checks need a shell feature (pipes, env expansion) wraps them in a script or package script and names that.
- Risk: [R-AI-670](../../security/risks/R-AI-670.md).
