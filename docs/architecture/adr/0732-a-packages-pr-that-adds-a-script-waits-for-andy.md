---
title: A build can name the package.json script its new package needs, and only Andy merges that packages PR
status: proposed (AI-1455; accepted when its PR merges)
date: 2026-12-31
amends: 0706 (a packages PR may add a script; one that does never merges on its own)
---

# 0732 — A packages PR that also adds a script waits for Andy

When a build needs an npm package the repo lacks, the platform adds it in a pull request of its own (a packages PR), which merges by itself when clean (ADR-0706). It added the package but no command to run it. MEDI-523 (browser tests) needs `@playwright/test` and `"e2e": "playwright test"`, so someone would still have edited `package.json` by hand.

A script is a command that CI, later builds and people run. The build writes it from ticket text, and nobody has read it when the PR opens.

## Decision

- **A build may name one script with each package it needs:** a name and a one-line command, in its plan's `packages`. It goes into the same workspace's `package.json`, in the same PR.
- **Only Andy merges a packages PR that adds a script**, in every merge mode. Its branch is `packages/scripts/<run>`. The control plane picks that name from the files it checked, and the merge check reads it, as it does for Improve PRs (ADR-0535). When the required checks pass, the PR's ticket goes to Needs-you at the next sweep instead of after a day, because a build waits on it.
- **Refused, with the reason on the ticket:** a name the workspace already has, an install hook (`postinstall`, `prepare` and the others npm or pnpm run by themselves), and `pre` or `post` in front of a script the workspace has, since that also runs by itself; and a script for a package the repo already lists, which someone adds by hand. No PR opens then, not even for the package.
- **The job that adds the script never runs it.** It writes the text into the file after its last pnpm command. The control plane checks the file again with the same rules.
- **The command is one line of printable ASCII without backticks,** at most 300 characters, so what Andy reads on the PR is what runs.

A packages PR without a script merges as before.

## Alternatives considered

- **Merge it on its own like any packages PR.** No wait for Andy. Rejected: dependency review and the package lookup judge packages, not commands, so one agent review would be all that stands between ticket text and a command on main.
- **Allow only commands that start with the new package's own program.** It could merge alone. Rejected: a program's name often differs from its package's, and its arguments can still run anything (`playwright test && ...`).
- **Open the PR without a refused script.** The package would land, but the build would stop again for the script, with the reason easy to miss.

## Consequences

- Good: no hand edit of `package.json` for a tool that needs a command.
- Bad: these builds wait for Andy's merge. We expect few, since most packages need no script.
- The PR's own checks run before he merges. If a check already calls the script's name when it exists (`pnpm run --if-present typecheck`), the new command runs there, as a command in any agent PR does.
- To undo: remove the field from the build's result. Packages PRs then add packages only.
