---
title: Dependabot npm patch and minor updates merge in low-risk mode
status: proposed (accepted when Andy merges AI-1159's PR)
date: 2026-12-24
amends: 0485 (its "Bad" consequence), 0092 (the high-risk list's Dependencies rows)
---

# 0561 — Dependabot npm patch and minor updates merge in low-risk mode

AI-1159. ADR-0116 planned for Dependabot's npm patches and 1.0+ minors to merge on their own, and ADR-0485 lets the merge queue take them through their owner ticket. But low-risk mode's high-risk list names `**/package.json` and `**/pnpm-lock.yaml`, so under `low-risk` every such bump waited for Andy. Andy decided (Dec 24, inbox walk): let them merge once checks pass.

## Decision Outcome

When the merge code has read a PR as Dependabot's own and in the npm class (`unownedMergeMiss` passed for a Dependabot PR: every `package.json` change a patch, or a minor of a 1.0+ package; only manifests and lockfiles change; every commit Dependabot's and signed by GitHub), the merge verdict gets the fact `dependabotNpm`. In `low-risk` mode, the high-risk rows `NPM_CLASS_HIGH_RISK_PATHS` (`**/package.json`, `**/pnpm-lock.yaml`, in `merge-paths.ts`) don't hold that PR. Every other row still does (`.npmrc` among them), and every other rule is unchanged: every check run on the head passed, both reviews clean, main green, the cap of 10 automatic merges of ticketless PRs per project per day.

The fact comes only from GitHub's facts (author, commits, patches), never PR text. Any other PR touching those files, a Dependabot major or 0.x minor, or one a person pushed to, still waits as before.

### Consequences

- Good: routine npm bumps merge in low-risk projects without Andy, as ADR-0116 planned.
- Bad: a compromised package release in a patch or minor merges once checks pass. Install scripts aren't detected (R-AI-992, unchanged). Mitigations: every check and both reviews pass first, the daily cap, Dependabot's own signed commits only, majors and 0.x minors still Andy's.
- One in, one out: no new setting, reason or screen; a fact on the verdict and one list.
