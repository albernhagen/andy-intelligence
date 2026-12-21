# Lint ratchet

The lint step fails a PR that makes the excused findings or the coverage floors looser than on its base (AI-823). It compares four files with the PR's base and names the file and entry:

- `eslint-suppressions.json`: a rule's total suppressed count rose (with the files where it rose). Moving a suppression between files, or lowering a count, passes.
- `knip.jsonc` (or `knip.json`, `.knip.json(c)`): an entry was added under any `ignore*` key, such as `ignoreIssues` or `ignoreDependencies`.
- any tracked `vitest.config.*`: a coverage floor (`lines`, `statements`, `functions`, `branches`) was lowered or removed.
- `coverage-gate.json`: an `otherSuites` pattern was added (files left out of the changed-line coverage gate, [`test-coverage.md`](test-coverage.md)).

**How it works:** `scripts/ratchet.mjs` runs inside `scripts/context-budget.mjs` in `pnpm ready` and the CI `check` job. It compares four kinds of config file with the PR's base from git and fails on any looser entry.

**How to use:** automatic on every PR. When it fails, fix the new finding or test the code instead of excusing it; locally, `pnpm ready` runs it against `origin/main`.

`scripts/ratchet.mjs` runs inside `scripts/context-budget.mjs`, with the same base, in `pnpm ready` and the `check` job's lint piece. It reads a few files from git: about 0.1 s. Without a base (a local run with no `origin/main`, or `CONTEXT_BUDGET_BASE=none`) it is skipped.

**Exceptions:** rare, and Andy's. He adds the `ratchet-accepted` label to the PR; the ratchet then prints each problem as `ACCEPTED` and passes, and the changed-line coverage gate warns instead of failing. The check reads the label from the PR event, so after adding it, push a commit or close and reopen the PR. A new managed rule recorded with `--suppress-rule` (catch-up `eslint-function-limits`) needs the label too.

**Managed projects:** the `ci-check` action runs the scripts from the pinned platform commit, so the ratchet and the changed-line gate arrive with the next baseline pin; no file to copy. The baseline's label list creates the `ratchet-accepted` label; a PR carrying it waits for Andy's merge.
