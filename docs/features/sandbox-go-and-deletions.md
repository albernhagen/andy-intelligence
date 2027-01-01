# Go builds and IDE-folder deletes in the build sandbox

Build, sync and fix agents can run `go build` and `go test`, run the project's pinned Go tools, and delete tracked IDE folders (`.idea/`, `.vscode/`), in every managed project, with the sandbox unchanged (AI-655, ADR-0235).

- **Go:** before the agent, the executor downloads the modules of every tracked `go.mod` (up to 20) outside the sandbox. Inside, Go runs offline (`GOPROXY=off`). A module the default branch doesn't already require stops the build, and the platform adds it in a pull request ([packages a build needs](plan-named-packages.md)). Fetching one from the proxy is only for running a tool.
- **Go tools:** up to 10 tools that check commands or tracked makefiles run as `go run <package>@<version>` (staticcheck) are downloaded too and run offline (AI-1558, ADR-0788). The version must be exact (`v0.6.1`, `2025.1.1`). A repo with an older `scripts/go-lint.mjs` gets this after its next baseline update.
- **Protected files a linter reads:** a root `CODEOWNERS` or `.terraform-version` the repo lacks shows as an empty, read-only file, so `prettier --check .` passes.
- **Deletes:** the agent lists the paths in its result's `deletePaths`. After it finishes, the executor deletes the files tracked under them, unless one is protected (workflows, CODEOWNERS paths, `infra/`, ...). Then the change fails with the reason, shown on the ticket.
- **Test reporters:** the sandbox unsets `GITHUB_STEP_SUMMARY` and the other runner file variables, so a reporter that writes the job summary skips it instead of failing.

**How it works:** the executor on GitHub Actions does the network and delete steps outside the sandbox, before and after the agent runs; the agent itself keeps the same limits.

**How to use:** nothing to turn on: it runs on its own in every build, sync and fix task on Actions. Not on the local runner yet.
