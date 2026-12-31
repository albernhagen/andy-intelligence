# 2026-12-30: The platform adds the packages a build needs (AI-1435)

- Andy chose "Platform opens and merges it" over merging each packages PR himself, then said that security reviews should cover new packages in all managed projects. So AI-1440 (the security review checks every package a PR adds) lands first, and a packages PR needs that review passed on its exact head.
- pnpm applies the 7-day wait to the whole lockfile, so one locked version younger than that refused every add. The versions already in the default branch's lockfile are left out of the wait, by exact version.
- New `packages/` branch prefix for the App. The review action's own list decides which App branches get reviewed, so a managed repo on older platform files leaves these PRs open for Andy.
