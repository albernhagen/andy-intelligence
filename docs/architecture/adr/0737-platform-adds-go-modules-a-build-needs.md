---
title: The platform adds the Go modules a build needs in its own PR, which Andy merges
status: proposed (AI-1474; accepted when its PR merges); amended by 0739 (a clean one merges by itself)
date: 2026-12-31
amends: 0706 (a build may also stop for Go modules; a PR that adds them never merges by itself)
---

# 0737 — The platform adds the Go modules a build needs

ADR-0706 lets a build that needs an npm package stop, get the package through a pull request of the platform's, and start again. A project written in Go had none of that: the build's result could name npm packages only, so someone added each module by hand.

## Decision

- **The same path as npm packages.** A build names the modules in `neededGoModules`, each with the folder of the `go.mod` that needs it, and stops. The same credential-free `packages` job works out the change on the default branch, the control plane checks it and opens a `packages/<run>` PR, and the ticket waits on that PR's ticket. The caps are the same: 5 per build, 3 PRs per ticket.
- **One PR holds npm packages or Go modules, never both.** A build that names both gets the packages first and names the modules again when it restarts.
- **The job uses Go's own tools.** It runs `go get` with the fixed settings of ADR-0235: only proxy.golang.org, every download checked against sum.golang.org, no other toolchain. `go get` reads source but never builds or runs it. It takes the newest tagged release at least 7 days old and asks for every package of the module (`<module>/...`), so whichever package the build imports compiles with Go offline.
- **Every version in `go.mod` that is new or raised must be tagged and 7 days old**, pulled-in modules included. A dependency known only by a commit is refused.
- **The control plane reads both files again.** `go.mod` may only gain modules and raise versions: any other changed line (`go`, `toolchain`, `replace`, `exclude`, `tool`, a comment) is refused, as is a removed module or a lowered version. `go.sum` may only gain hashes. One PR may change at most 150 modules.
- **Andy merges it, in every merge mode.** The PR lists the modules named, those pulled in, and each raised version with the old one. The security review can't look Go modules up yet, so no rule could stand in for him.
- **What can't be added goes to Needs-you with the reason:** an unknown module, no tagged version or none old enough, a newer Go than `go.mod` says, a folder that isn't on the default branch, a `go.mod` older than Go 1.17 (it doesn't list pulled-in modules), or a folder that vendors its modules.

## Alternatives considered

- **Read the module proxy's HTTP API instead of running Go.** No Go on the runner, but it means writing version selection and hash checks again, which Go already does.
- **Add only the module's top package** (`go get <module>`). A smaller change, but a build that imports another package of the module then fails offline and stops again.
- **Let the build edit `go.mod` itself.** One PR fewer, but the new module would sit inside a feature PR, as ADR-0706 rejected for npm.

## Consequences

- Good: nobody edits `go.mod` by hand for a build; Andy reads one list and merges.
- Bad: the wait is weaker than npm's. The proxy gives the date of the tagged commit, which its author sets, not the date it was published (R-AI-1474).
- Bad: adding every package of a module can pull in modules the build never uses. `go mod tidy` in the build's own PR drops them.
- `go.sum` may also gain hashes of module versions Go only looked at. They pin what those versions contain; `go.mod` doesn't require them.
