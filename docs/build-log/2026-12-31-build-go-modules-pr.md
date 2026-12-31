# 2026-12-31: The platform adds the Go modules a build needs (AI-1474)

- A build that needs a Go module its repo lacks now names it and stops; the platform opens a pull request that changes only `go.mod` and `go.sum`, and the build starts again when Andy merges it ([ADR-0737](../architecture/adr/0737-platform-adds-go-modules-a-build-needs.md)). It is the npm flow of AI-1435 with its own files and checks.
- These PRs wait for Andy in every merge mode: the security review doesn't look Go modules up yet.
- Checked with the real `go` command against a local module proxy in tests, not yet against proxy.golang.org: the build sandbox can't reach it for this repo, which has no `go.mod`.
