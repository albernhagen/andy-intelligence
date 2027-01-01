---
title: Only a recognised check names a "CI never runs" ticket, never a deploy or release
status: proposed (AI-1576; accepted when its PR merges)
date: 2027-01-01
amends: 0785 (which make targets and package scripts may name a ticket; the project's own check commands may too)
---

# 0796 — Only a recognised check names a "CI never runs" ticket

AI-1576. Found by the security review of PR #1398: ADR-0785 let any make target or package script of the default branch name a ticket in Up next. A build agent misled by ticket text could report `make deploy` or `pnpm release` as unrun, and a ticket asking CI to run it on every pull request would be queued without Andy.

## Decision

A command no CI job runs names a ticket only when it is one of these:

- one of the project's check commands (its own, else those detected from its repo, else the default), compared as written with every script and path kept (see below);
- a make target or package script of the default branch that reads as a check: its first word is `check`, `e2e`, `fmt`, `lint`, `staticcheck`, `test`, `typecheck` or `vet`, and nothing in it says it acts. A name holding `deploy`, `destroy`, `migrat`, `promot`, `publish`, `push`, `releas` or `rollback` anywhere is refused, as is one with a word starting `apply` or `ship` (words split at punctuation and at camelCase). So `test-and-deploy`, `test:deployStaging` and `e2e:publishes` are refused and `lint:changed` is accepted;
- a known check tool with listed subcommands and flags, as before.

CI commands are compared in a shared form that drops paths, and keeps only the script an interpreter runs (`node`, `python3`, `bash`, also behind `uv run`). That form can't match the project's own commands: `pnpm tsx scripts/verify.ts` shrinks to `pnpm tsx`, as does `pnpm tsx scripts/deploy.ts`. So an own command is matched with only quiet flags, a pick of one workspace and a leading `./` on arguments removed, and the ticket is then named with those paths.

Any other command is named in the build's comment only. ADR-0785's other limits stand.

## Rejected

- **A list of forbidden names alone:** every name nobody thought of would pass.
- **Exact names only:** `test:firestore` and `lint-changed` are usual names for real checks.
- **Read the recipe to see what it does:** a recipe is a program; reading it can't prove it deploys nothing.

## Consequences

- Good: a deploy or release target never reaches Up next through a build's result.
- Bad: a real check under another name (`make verify`) gets no ticket unless it is one of the project's check commands. The build's comment and the PR still name it.
- Bad: only the name is judged. A merged `test` script that also deploys would still pass.
- Tickets filed before this are left as they are.
- Managed projects get it with no change: the control plane does this for every project.
