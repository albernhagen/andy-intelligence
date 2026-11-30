# 2026-11-30: Agents get their own PR checks green (AI-415)

**Why:** PR #478 to PR #486 kept failing the same checks: `check-test` under a coverage floor, CodeQL file races, `ui-screenshots` needing baselines from CI's Playwright image, the `release-note` before-and-after table missing, stale or mangled, review-bot findings, and stale bases after another merge. Sessions often handed Andy the fix as commands.

**Decision (Andy, 2026-11-30):** fixing CI is part of an agent's PR work. Where a cloud session can't (no Docker, CI artifacts blocked, edits that mangle image links), it uses Andy's Mac through Remote Control instead of asking him.

**What changed:** `docs/runbooks/pr-checks.md` lists each recurring failure with its fix; `AGENTS.md` points to it and runs `pnpm test --coverage` before a PR, as CI does.
