# Packages a build needs

A build can't install npm packages or Go modules the repo doesn't have. When it needs one, the platform adds it in a pull request of its own and starts the build again (AI-1435, ADR-0706; Go modules: AI-1474, ADR-0737).

**How it works:** the platform opens the pull request, waits for it, and starts the build again.

1. The build stops and names the packages in `neededPackages`, with the kind and workspace of each in its plan.
2. The executor's `packages` job, which holds no credentials, picks each version (the newest at least 7 days old) and changes only `package.json` and `pnpm-lock.yaml`. No package code runs.
3. The control plane checks the change and opens the PR "Add X" from a `packages/` branch, with its own ticket. The build's ticket goes back to Ready and waits on it.
4. The PR merges on its own when every check is green and dependency review and the security review both passed on it. The security review must have looked up every package the PR adds. Under the Manual merge mode, Andy merges it.
5. The build starts again. A build that only stopped for a package doesn't count toward the ticket's limit of 4 builds.

**Go modules** go the same way, with four differences:

- The build names each in `neededGoModules`, with the folder of the `go.mod` that needs it.
- The PR changes only `go.mod` and `go.sum`. The job takes the newest tagged version at least 7 days old, and every module that pulls in must be tagged and that old too.
- Andy merges the PR in every merge mode. It lists what is added, what that pulls in, and each raised version with the old one.
- A build that also names npm packages gets those first, then asks for the modules.

**How to use:** npm packages need nothing from you; merge a PR that adds Go modules once you have read its list. To stop a package, close its PR: the ticket comes back to Needs-you.

**When it needs Andy:** the ticket goes to Needs-you with the reason when the packages can't be added (not on npm, too new, not a pnpm repo, a workspace that isn't on the default branch yet, or a fourth packages PR for one ticket; for a Go module also: no tagged version, a newer Go than `go.mod` says, or a folder that vendors its modules), when the ticket already used its 4 builds, or when the PR is closed. A PR that stays red for 2 hours flags its own ticket. A PR that conflicts is closed and the build asks again by itself.

**Where to see it:** the build's agent task page ("Packages the repo doesn't have") links the PR with each version, or says why there is none. MCP `get_run` has the same in `packagesRequest`.

**Limits:** 5 npm packages and 5 Go modules per build, 150 modules changed per PR, 3 packages PRs per ticket (so at most 3 builds that don't count toward the 4), and the 10 automatic merges a project gets each day. pnpm 10.19 or later; a `go.mod` at Go 1.17 or later. Private Go modules can't be added.

**Managed projects:** the job and the control plane parts apply at once. The PR's reviews run only once the repo has the platform files that ship with this change; until then the PR stays open and Andy is asked.

**Code:** `scripts/executor-packages.mjs`, `scripts/executor-go-modules.mjs`, `packages/domain/src/packages-prs.ts`, `packages-check.ts`, `packages-go.ts`, `unowned-merge.ts` (`packagesMergeMiss`), `packages-review.ts`.
