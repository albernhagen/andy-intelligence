# 2027-01-01: The build sandbox runs a project's pinned Go tools (AI-1558)

- Tools that checks or makefiles run with `go run <package>@<version>` (staticcheck in MEDI) are downloaded before the agent and run offline (ADR-0788). Filling the cache was not enough: Go 1.26 refuses to run a cached tool with `GOPROXY=off`, so the cache folder itself is the proxy.
- The unreadable root `CODEOWNERS` was already fixed by AI-1405 and AI-1417. The sandbox self-test didn't show it, because its copy of the steps dropped the file again; it now keeps it and runs Prettier on it. An absent `.terraform-version` gets the same empty, read-only file.
