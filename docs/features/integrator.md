# Integrator

When every ticket of an epic has merged, the system starts one integrator task on the epic (AI-857, ADR-0352). It runs the project's e2e command (Project settings, E2E command; `e2eCommand`) on the latest default branch and records the result on the epic as a comment that starts "Integrator: the e2e command passed", "failed" or "didn't run", with the command and commit.

- **When:** the move that puts the epic in Done, or in Waiting for your check, because its last ticket reached Done. Closing an epic that waited for your check doesn't start a second one.
- **Caps:** the usual ones (agent tasks at once, the cap across projects, GitHub's API limit, the spend cap, the quota reserve, pause). When one holds it, the epic's status line reads "Integrator waits: cap" and a comment says which cap; the next scheduler pass (any dispatch event) tries again.
- **Skipped:** no e2e command set, builds off, or one already running for the epic. Logged as `integrator skipped` (component `runs`).
- **Limits:** read-only, 30 turns, 45 minutes, never retried. A failed task flags the epic Needs-you with its reason.

**How to use:** set the project's E2E command (Project settings → Defaults, or MCP `set_setting` `e2eCommand`); nothing else to do. Read the result in the epic's comments; a waiting start shows on the epic's status line.

**Not yet:** the executor gives the `integrate` step no shell until its profile and workflow list it (kept paths, Andy's change), so for now each task reports "didn't run" with a `missing_tool` blocker.
