---
title: The platform adds the packages a build needs in its own PR, which merges by itself when clean
status: proposed (AI-1435; accepted when its PR merges); amended by 0732 (a packages PR may add a script; Andy merges that one) and 0737 (Go modules too); amended by 0762 (a PR reviewed from main: packages from the record)
date: 2026-12-30
amends: 0285 (a build that needs a package no longer waits for Andy's PR), 0485 (what the App's PRs need to merge on their own)
---

# 0706 — The platform adds the packages a build needs

Since ADR-0285 a build that needs an npm package the repo lacks stops, and its ticket waits in Needs-you until Andy adds the package in a PR of his own. On 2026-12-30 that was three of MEDI's Needs-you rows. ADR-0156 had a trusted job that installed packages into the build's own checkout after Andy approved a plan; it went with the plan step.

Andy chose on 2026-12-30: the platform opens the PR itself, and it merges by itself when it is clean. He also said that the security review should cover new packages, in every managed project.

## Decision

- **A job with no credentials works out the change.** When a build stops with `neededPackages`, the executor's `packages` job checks out the default branch and runs `pnpm add` for the names the build gave: lockfile only, no package scripts, no pnpmfile, one exact version at least 7 days old, at most 5 packages, only the named workspaces' `package.json` and `pnpm-lock.yaml`. It holds no model credential, OIDC token or write token, and runs no package code.
- **The control plane checks the change and opens the PR.** It takes the files on `POST /runs/{id}/packages`, from the build's own executor run only. It refuses anything but added packages at exact versions, or a lockfile source that isn't the npm registry, and commits to a new `packages/<run>` branch as the App. The build's partial change is dropped.
- **The ticket waits on that PR, not on Andy.** It goes back to Ready, blocked by the PR's own ticket.
- **The PR merges on its own** through the App PR path (ADR-0485) under All clean and Low risk, never under Manual. On top of every check passing, `scans` (dependency review) and `security-review` must both have succeeded on that exact head; skipped or missing doesn't count. A review skipped by design is green too, so the review's comment must also name every added package as looked up on that head (AI-1440's `new-packages` marker). The PR must be the App's one signed commit, on package files only.
- **When it merges, the build starts again.** If the PR conflicts, it closes and the build asks again from the newer default branch. If a required check stays red for 2 hours, or someone closes the PR, Andy is asked.
- **When no PR can open**, the ticket goes to Needs-you as before, now with the reason.

At most 3 such PRs per ticket. They count toward the 10 automatic merges a project gets each day.

## Alternatives considered

- **Andy merges the PR.** Safer against a bad package, but each one still waits on him, which is the problem.
- **Install into the build, as ADR-0156 did.** One PR fewer, but the new package would then land inside a feature PR, which no rule could tell apart from any other change to `package.json`.

## Consequences

- Good: a build that needs a package no longer needs Andy.
- Bad: no person reads a new package before it is on main. A malicious release older than 7 days with no advisory is stopped only if the security review or the project's checks catch it (R-AI-1435).
- A managed repo reviews these PRs only from the platform files version that ships `packages/` as a review branch. On an older version the review check fails, so the PR stays open and Andy is asked.
- Only pnpm repos (10.19 or later), and only workspaces already on the default branch. Others go to Needs-you with the reason.
