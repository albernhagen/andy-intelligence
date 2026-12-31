# Packages a build needs

A build can't install npm packages or Go modules the repo doesn't have. When it needs one, the platform adds it in a pull request of its own and starts the build again (AI-1435, ADR-0706; Go modules: AI-1474, ADR-0737).

**How it works:** the platform opens the pull request, waits for it, and starts the build again.

1. The build stops and names the packages in `neededPackages`, with the kind and workspace of each in its plan. If a package needs a new `package.json` script to run it (`"e2e": "playwright test"`), the plan names that too (AI-1455, ADR-0732).
2. The executor's `packages` job, which holds no credentials, picks each version (the newest at least 7 days old) and changes only `package.json` and `pnpm-lock.yaml`. No package code runs. A named script is written into the same `package.json` last, and never run.
3. The control plane checks the change and opens the PR "Add X" from a `packages/` branch, with its own ticket. The build's ticket goes back to Ready and waits on it.
4. The PR merges on its own when every check is green and dependency review and the security review both passed on it. The security review must have looked up every package the PR adds. Under the Manual merge mode, Andy merges it. **A PR that also adds a script always waits for Andy**, because CI may run the command: once its required checks pass, it shows in Needs-you.
5. The build starts again. A build that only stopped for a package doesn't count toward the ticket's limit of 4 builds.

**Go modules** go the same way, with four differences:

- The build names each in `neededGoModules`, with the folder of the `go.mod` that needs it.
- The PR changes only `go.mod` and `go.sum`. The job takes the newest tagged version whose commit is at least 7 days old, and every module that pulls in must be tagged and that old too. The commit's date is its author's to set.
- The PR merges on its own by the same rules as an npm one (AI-1475, ADR-0739), under the All clean and Low risk modes. The security review must have looked up every module it adds, and confirmed from Go's checksum database, whose order the author doesn't set, that each version is at least 7 days old. A PR that raises the version of a module the repo already has waits for Andy.
- A build that also names npm packages gets those first, then asks for the modules.

**In an agent's ordinary PR**, a new Go module holds the PR for Andy unless dependency review passed and the security review looked it up on that commit; so does an added or removed `replace` line. The Needs-you note says which module.

**How to use:** nothing to do for a PR that merges on its own. When a Go modules PR waits for you, read its list, then merge it. To stop a package, close its PR: the ticket comes back to Needs-you.

**When it needs Andy:** the ticket goes to Needs-you with the reason when the packages can't be added (not on npm, too new, not a pnpm repo, a workspace that isn't on the default branch yet, a fourth packages PR for one ticket, or a refused script; for a Go module also: no tagged version, a newer Go than `go.mod` says, or a folder that vendors its modules), when the ticket already used its 4 builds, or when the PR is closed. A PR that stays red for 2 hours flags its own ticket. A PR that conflicts is closed and the build asks again by itself.

**Where to see it:** the build's agent task page ("Packages the repo doesn't have") links the PR with each version, or says why there is none. MCP `get_run` has the same in `packagesRequest`. The PR's security review comment names what it looked up and what it couldn't check.

**Refused scripts:** a name the workspace already has, an install hook such as `postinstall` or `prepare`, or `pre` or `post` in front of a script the workspace has. Nothing is added then. A script goes only with a package the repo lacks: if the package is already there without the script, the request is refused and the ticket says to add the script by hand.

**Limits:** 5 npm packages (one script with each) and 5 Go modules per build, 150 modules changed per PR, of which a review looks up 60, 3 packages PRs per ticket (so at most 3 builds that don't count toward the 4), and the 10 automatic merges a project gets each day. pnpm 10.19 or later; a `go.mod` at Go 1.17 or later. Private Go modules can't be added.

**Managed projects:** the job and the control plane parts apply at once. The PR's reviews run only once the repo has the platform files that ship with this change; until then the PR stays open and Andy is asked.

**Code:** `scripts/executor-packages.mjs`, `scripts/executor-go-modules.mjs`, `packages/domain/src/packages-prs.ts`, `packages-check.ts`, `packages-go.ts`, `unowned-merge.ts` (`packagesMergeMiss`), `packages-review.ts`, `gate-go-mod.ts`; the review's lookups: `scripts/review-packages.mjs`, `scripts/review-go-modules.mjs`.
