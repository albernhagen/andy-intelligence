# Placeholder check

The lint step fails a PR that adds a line still holding a known placeholder, such as an image pinned to `@sha256:REPLACE_WITH_DIGEST` (AI-997). Each failure names the file and line. Before this, only the adversarial review caught one.

The placeholders: `REPLACE_WITH_…`, `REPLACE_ME`, `CHANGE_ME` (or `CHANGEME`), `TODO-digest` (any case) and an all-zero `sha256:` digest, as whole words, so `replaceWith(` in code never matches.

Not checked: docs (`docs/` or `doc/` folders, `.md`, `.mdx`, `.markdown`, `.rst`), test files (`*.test.*`, `*.spec.*`, `*_test.go`, `test_*.py`, `*_test.py`) and `test/`, `tests/`, `__tests__/`, `fixtures/`, `__fixtures__/`, `testdata/`, `__snapshots__/` folders. Only added lines count: a placeholder already on the base passes until a PR edits its line.

**How it works:** `scripts/placeholder-check.mjs` runs inside `scripts/context-budget.mjs`, with the ratchet's base, in `pnpm ready` and the CI `check` job's lint piece. It reads `git diff -U0` against the base, plus untracked files, and matches each added line.

**How to use:** automatic on every PR. When it fails, replace the placeholder with the real value (for an image, look up the digest from the registry and pin it). A failed `check` hands its log, with the file and line, to the fix task like any other failure. Locally, `pnpm ready` runs it against `origin/main`; without a base it is skipped. There is no label to accept one: rename a real value that happens to match.

**Managed projects:** the `ci-check` action runs the scripts from the pinned platform commit, so the check arrives with the next baseline pin; no file to copy.
