---
title: Build sandbox gets Go modules and deletions from outside
status: proposed, amended by 0405 (stack registries on the sandbox allowlist, AI-964), 0788 (pinned Go tools, AI-1558)
date: 2026-12-08
amends: 0072 (dependencies installed outside the sandbox)
---

# 0235 — The build sandbox gets Go modules and deletions from outside

AI-655. MEDI-12 (move a Go API, delete IDE folders) failed every time: the sandbox's network allows only `registry.npmjs.org`, so `go build` couldn't fetch modules; Claude Code keeps IDE folders (`.idea/`, `.vscode/`) read-only, so `git rm .idea` failed; and `pnpm test` died writing the runner's step summary, which lives under runner temp, hidden from the sandbox. Restarting the build changed nothing.

## Decision

| Topic        | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Go modules   | Like ADR-0072's install: before the agent, outside the sandbox, `go mod download all` for every tracked `go.mod` (at most 20; base commit via the pre-agent `.git` copy) into `/tmp/go-mod`, which the sandbox reads but can't write. Fixed env: `GOPROXY=https://proxy.golang.org`, `GOSUMDB=sum.golang.org`, `GOTOOLCHAIN=local`, no private or insecure hosts. Go from `actions/setup-go` (stable). Each module's `go.mod` and `go.sum` are restored afterwards, so the download never shows up as the agent's change; a failed download only warns. |
| Inside       | `GOPROXY=off`, `GOFLAGS=-mod=mod`, `GOTOOLCHAIN=local`, `GOENV=off`, `GOTELEMETRY=off`; build cache and `GOPATH` under `/tmp/agent`. No Go host joins the network allowlist. A module the base commit doesn't require can't be fetched (as with npm packages). Checked: `go build`, `go test` and `go vet` work as an unprivileged user against a read-only cache, filling a missing `go.sum` from it.                                                                                                                                                  |
| Deletions    | The build result gets `deletePaths` (at most 20 repo-relative paths). After the agent, outside the sandbox, `scripts/executor-delete.mjs` expands each literally to the files tracked at the base commit and deletes them, refusing everything if any path is invalid, untracked, inside `.git` or protected (profile Edit denies, base-commit CODEOWNERS), or reached through a symlinked directory. A refusal fails the change with the reason. The deletions join the change's deleted-files list (AI-652), so publish checks them again.            |
| Step summary | The sandbox unsets the runner's file-command variables (`GITHUB_STEP_SUMMARY`, `GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_STATE`), so reporters skip the summary instead of failing. Pointing them into `/tmp/agent` was rejected: the runner sets them per step and they would still be unreadable.                                                                                                                                                                                                                                         |

## Consequences

- Go projects build and test offline in the sandbox; every managed project gets it from the shared executor workflow, no repo change.
- The job holding the model credential now downloads Go modules: files only, checksum-verified, no code runs (`go mod download`, local toolchain).
- Deleting IDE folders works without loosening the sandbox; a protected path still needs a person.
- Not yet on the local runner (ADR-0089), which has no Go step or `deletePaths`.
- Risk: [R-AI-655](../../security/risks/R-AI-655.md).
