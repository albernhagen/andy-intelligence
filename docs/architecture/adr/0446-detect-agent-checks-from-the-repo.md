---
title: A project with no agent checks runs those detected from its repo
status: proposed
date: 2026-12-22
amends: 0240 (project check commands)
---

# 0446 — A project with no agent checks runs those detected from its repo

AI-685. Under ADR-0240 a project with no `checkCommands` ran the four `pnpm run --if-present` scripts, which fail for a Go-only repo until someone sets the checks by hand. Andy wants it automatic by default.

## Decision

| Topic   | Decision                                                                                                                                                                                                                                                                                                                                                              |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rule    | The repo's default-branch root file names decide: `go.mod` gives `go vet ./...`, `go test ./...`, `go build ./...`; `pnpm-lock.yaml` or `package.json` gives the default pnpm scripts; both give Go first, then pnpm. Neither, or a failed read: the default pnpm scripts, and the failure is logged. File contents are never read; the commands are fixed constants. |
| Order   | What a task runs: the project's own `checkCommands`, else the detected list, else the default (`checksRunOf`, `packages/contracts`).                                                                                                                                                                                                                                  |
| Storage | `Project.detectedChecks` (`repo`, `commands`, `readFailed`, `at`), written only by the domain, never a setting: not in `ProjectSettings`, not in Settings changes. Projects stored before it read as null.                                                                                                                                                            |
| When    | At a build, sync or fix start (and a task eval of those steps) with no own checks: one `getRepo` and one root listing, at most once a day per project and repo (a failed read: once an hour, ADR-0191). Refine and review starts read nothing. The run context reads the stored list at claim, so the prompt and the executor see the same commands.                  |
| Showing | Web Settings → Defaults → **Agent checks** says "Detected from the repo" with the list and uses it as the box's placeholder; MCP `get_project_settings` gives `checksRun` and `checksSource` (`own`, `detected`, `default`). Saving own checks replaces them.                                                                                                         |

Rejected: a per-instance memory cache (each Cloud Run instance would read again, and the settings page and MCP couldn't show the result without their own code-host read); detecting on every settings page load (an unbounded read per view); reading `package.json` scripts to pick commands (repo text would then shape a command line).

## Consequences

- A new Go project needs no settings change for its checks after its first task start.
- The settings page shows the detected list only after the first editing task start; before that it shows the default.
- A repo that adds `go.mod` gets Go checks within a day of the change.
