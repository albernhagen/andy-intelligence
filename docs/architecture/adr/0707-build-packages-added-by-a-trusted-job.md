---
title: A build's npm packages are added by a trusted job, and only Andy merges the PR
status: proposed (AI-1437; accepted when its PR merges)
date: 2026-12-30
amends: 0285 (a build that needs a package no longer waits for a PR by Andy), 0156 (its safety rules, without the plan step), 0072 (the install before the agent)
---

# 0707 — A build's npm packages are added by a trusted job, and only Andy merges the PR

A build can't add an npm package: the sandbox keeps it away from the lockfile and `node_modules`. Since ADR-0285 such a build stopped and asked Andy for a PR of his own. MEDI-523 (browser tests) failed twice for lack of `@playwright/test`; MEDI-516 (base map) was finished by hand for lack of `maplibre-gl`. Andy (2026-12-30) wants no hand-made PRs, and to be the only one who merges protected files.

## Decision

- **The build asks.** It stops with the names in `neededPackages` and, for each, an entry in `plan.packages`: name, runtime or dev, folder, why, and an optional script.
- **The platform starts it again, once.** The next build carries the packages (`Run.packages`). A build that already had packages and stops for more waits in Needs-you; Andy's start adds those too. At most 5 per ticket, counting both.
- **A trusted `deps` job adds them** in `claude-executor.yml`, before the agent job. It holds no model credential, OIDC token or App token, and reads contents only. ADR-0156's rules stand: names only, `pnpm add --lockfile-only` with scripts and hooks off, versions at least 7 days old, pnpm 10.16 or newer, no cooldown exemptions, only the named `package.json` files and `pnpm-lock.yaml` may change, no lockfile source outside the npm registry. New: a settings file naming any other host is refused, since pnpm leaves another registry's address out of the lockfile.
- **The agent job uses the result as is.** It starts on the commit the packages were resolved on, writes the files before the usual frozen install, and after the agent compares them with the copy outside the sandbox. A build that edited one is refused.
- **Scripts are a field, not a file edit.** A package may bring one script, such as `e2e`: `playwright test`. It follows the check-command rules (one plain command, no shell syntax). The job adds it only if the name is free, isn't one the package manager runs on its own (`postinstall`, `prepare`, `pretest`) and wouldn't run before or after an existing script.
- **Andy merges.** A changed `package.json` is protected in every merge mode, Autopilot on or off; a test pins that for a new package, so AI-1372 can't loosen it. The PR and its merge card name each package and why.
- **A refusal ends it.** The ticket goes to Needs-you with npm's or the job's reason and nothing retries. Andy's next start asks afresh and tells the agent why, so a bad name can't fail every start.

## Rejected

- **The sandbox writes `package.json`:** the agent could then change what every check runs.
- **Approve the packages before the build:** a second stop for Andy. He reads them on the PR, and nothing from a package runs outside the sandbox before that but CI, as for any PR.
- **A script field without a package:** no ticket needs it yet; it would let a build ask for a new script at any time.

## Consequences

- Good: a ticket that needs a package takes one PR from the platform and one merge from Andy.
- Bad: such a ticket costs a stopped build and about a minute for the extra job. A PR that changes `package.json` still gets no update-from-main or fix task (ADR-0083, ADR-0178): those never install from files a PR changed.
- Accepted: the agent's sandbox, which has no model credential in its shell, runs code from a package before Andy has seen it (R-AI-1437).
- Not changed: Claude Code's sandbox protects the root `package.json`, the lockfile and `node_modules/.bin`, but Bash can write a nested `package.json`. On a build given packages, the comparison above catches that. On any other build the edit reaches the PR, which waits for Andy. Closing it needs a line in `platform/executor/profile.json`, which only Andy changes.
