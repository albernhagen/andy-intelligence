# Ready check and /ship-pr

`pnpm ready` runs every local check a PR needs in one command, in CI's order (AI-440): lockfile sources, lint, the context budget against `origin/main`, typecheck, tests with the coverage floors, build. With `--body <file>` it also checks a PR description: the ticket link, the release-note block and the required sections (`## Summary`, `## Risks`, `## How verified`, AI-666), with the release-note check's own parser. Every step runs even after one fails; the summary names what to re-run. The `/ship-pr` skill takes a finished change to a PR Andy can merge: the ticket through MCP, `pnpm ready`, the description from the template, the assignee, then every check watched and fixed, review findings answered, screenshots refreshed. Its rules live in [`ship-pr.md`](../../platform/procedures/ship-pr.md), so any harness can follow them.

**How it works:** `pnpm ready` runs `scripts/ready.mjs`, which runs CI's checks locally in CI's order and names every failure at the end. `/ship-pr` is a Claude Code skill that follows `ship-pr.md` to open the PR and see it through its checks.

**How to use:** `pnpm ready [--body <file>] [--only <step,step>] [--base <ref>]`; steps: `lockfile`, `lint`, `context`, `typecheck`, `test`, `build`, `note`. `/ship-pr` in Claude Code, or follow the procedure in any session.
