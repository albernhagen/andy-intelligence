# 2026-12-06: The App sets up a new repo when its baseline PR merges (AI-564)

- **What:** a merged registration PR (`baseline/<sha7>`) makes the App apply the baseline GitHub settings and create the `agent` environment, main only (ADR-0216). Repo settings, reusable workflows and agent environment no longer show commands on the setup path.
- **Found:** AI-563 did not create the environment; the CLI's `token` was the only path. GitHub's docs confirm Administration write (granted for ADR-0173) covers environments and branch rules, so no new permission.
- **Review changes:** settings always from the source's `main` (a branch name could point at an older, weaker commit); one Needs-you ticket per repo; only a 401, or a 403 naming no rate limit, counts as a missing permission; the branch rule allowlist is exactly `main`.
- **Overlap:** PR #613 (AI-577) applies settings on update-PR merges, so here an update merge only creates a missing environment, unless the repo's setup ticket is open: then it redoes everything, so the ticket closes only once the settings are applied too.
