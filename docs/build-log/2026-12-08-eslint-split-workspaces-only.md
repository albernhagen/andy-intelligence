# 2026-12-08: Lint split script only where lint calls it (AI-681)

MEDI's baseline update PRs (medi 16 to 25) were each held by an adversarial should-fix: `scripts/eslint-split.mjs` arrived unwired and untested. The baseline (AI-610) shipped it to every managed repo, but only a pnpm workspace switches its `lint` to it (catch-up `eslint-per-package`), so elsewhere it was dead code the agents couldn't change. The same finding drove a misleading "every logic change needs tests" config proposal.

- New manifest field `ifRepoHas`: a managed file written, and drift-checked, only in a repo that has that path. `scripts/eslint-split.mjs` now has `ifRepoHas: pnpm-workspace.yaml`.
- One filter, `forRepo` (`platform/baseline/files.mjs`), used by the App's plan (registration and update PRs, drift page), the CLI's `files` and `check`.
- The single-package starter lints with `eslint .` again (the script did the same there).
- Not done here: reviews ignoring findings on unchanged managed files (AI-681's second criterion). Once the script stops arriving the finding goes away; split to its own ticket.
