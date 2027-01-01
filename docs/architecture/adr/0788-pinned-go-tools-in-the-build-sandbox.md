---
title: The executor downloads the Go tools a project's checks pin
status: proposed (AI-1558; accepted when its PR merges)
date: 2027-01-01
amends: 0235 (Go modules from outside), 0405 (the Go fetch a command makes itself)
---

# 0788 — The executor downloads the Go tools a project's checks pin

AI-1558. `make staticcheck` runs `go run honnef.co/go/tools/cmd/staticcheck@<version>`. `go run <package>@<version>` ignores the project's `go.mod`, so the modules ADR-0235 downloads don't cover the tool. Builds of MEDI reported "could not run staticcheck" about 35 times.

## Decision

- **Which tools:** before the agent, `scripts/executor-go-tools.mjs` reads the project's check commands and every tracked makefile of the commit the agent starts from, fills in the makefiles' own variables, and lists each `go run <package>@<version>`. Only a public package path at an exact version counts: a Go version (`v0.6.1`) or a release tag in digits (`2025.1.1`). At most 10 tools, from at most 20 makefiles of 64 KB.
- **How they are fetched:** `go install -n <tool>` in an empty folder, outside the sandbox, with ADR-0235's fixed settings (public proxy and checksum database only, local toolchain). It resolves the tool as `go run` does and downloads what it needs; `-n` prints the build and runs none of it. Everything lands in `/tmp/go-mod`, which the agent can read and not change.
- **Inside, when a project has such a tool:** `GOPROXY=file:///tmp/go-mod/tool-proxy,off` and `GOSUMDB=off`. That folder lists the tools' own modules and no other. With plain `GOPROXY=off`, `go run` refuses a cached tool, because it first looks up the tool's newest version for a deprecation notice. The checksum database needs the network; the download already checked every module against it. A project without such a tool keeps `GOPROXY=off`.
- **A tool's dependencies can't reach the project's `go.mod` by a Go command:** `go build`, `go mod tidy` and `go get` find no module in the proxy, and the download step removes the version records it added for those dependencies, so `go get <module>@<version>` fails too. Left: a `require` line written by hand builds from the cache, and the tool's own module can be imported at the pinned version. Both show in the PR's `go.mod` diff.
- **A command that fetches another module itself** (ADR-0405) now also sets `GOSUMDB=sum.golang.org`, so that fetch is still checked. The build prompt says so.
- **A failed download warns** and the task goes on. No tool download runs past 8 minutes into the step.

## Rejected

- **The whole download cache as the proxy:** `-mod=mod` then resolves a project's missing import from a tool's dependency and writes it into `go.mod` unasked.
- **Only the make targets a check names:** needs make's own rules (includes, prerequisites, calls to other makefiles). Reading every line costs at most a few unused downloads.
- **Running the tool once outside the sandbox to fill the cache:** runs third-party code in the job that holds the model credential.
- **`go mod download` of the tool's module:** gets that module without the ones it needs.
- **Keeping the checksum database on inside:** it needs cached proofs that match the order of the lookups, so the same check could pass once and fail the next time.

## Consequences

- Managed projects get it from the shared executor workflow. One condition: a `scripts/go-lint.mjs` from before this change skips golangci-lint only at `GOPROXY=off`, and would fail the project's lint with the new setting. The executor leaves the tools out for such a repo until its baseline update replaces the file.
- `sandbox-self-test` runs a makefile target with a pinned tool inside the sandbox, with no Go host allowed.
- Risk: [R-AI-655](../../security/risks/R-AI-655.md).
