# 2026-12-01: `pnpm ready` and `/ship-pr` (AI-440)

**Why:** sessions ran the local checks one by one and learned Andy's PR rules from the project topic in Claude, which the repo could not see. A session without that topic missed them.

**What was added:**

- `pnpm ready` (`scripts/ready.mjs`): CI's `check` steps in one command, plus the PR description (ticket link, release-note block) with `--body <file>`.
- `platform/procedures/ship-pr.md` with the thin skill `.claude/skills/ship-pr`: the PR rules, from the ticket to green checks.

**Not done:** `pnpm ready` is not carried to managed projects; their `AGENTS.md` template still names the four commands. The executor's `build.md` and `sync.md` keep their own check lists.
