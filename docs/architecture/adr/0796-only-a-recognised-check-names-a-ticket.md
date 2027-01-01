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

- one of the project's check commands (its own, else those detected from its repo, else the default), compared in the same shared form as CI commands;
- a make target or package script of the default branch that reads as a check: its first word is `check`, `e2e`, `fmt`, `lint`, `staticcheck`, `test`, `typecheck` or `vet`, and none of its words is `apply`, `deploy`, `destroy`, `migrate`, `promote`, `publish`, `push`, `release`, `rollback` or `ship`. Words are the runs of letters and digits, so `test-and-deploy` is refused and `lint:changed` is accepted;
- a known check tool with listed subcommands and flags, as before.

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
