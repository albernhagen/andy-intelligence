# Integrator

When every ticket of an epic has merged, the system starts one integrator task on the epic (AI-857, ADR-0352). It runs the project's e2e command (Project settings, E2E command; `e2eCommand`) on the latest default branch and records the result on the epic as a comment that starts "Integrator: the e2e command passed", "failed" or "didn't run", with the command and commit.

- **Epic waits (AI-858, ADR-0357):** while the integrator runs for the project, an epic whose tickets have all merged waits in Waiting for your check instead of Done.
- **Pass:** the epic moves to Done. An epic with "needs your check" on keeps waiting for you.
- **Fail:** the agent groups failing tests by cause; each group (at most 5) opens one bug ticket inside the epic, titled "Fix e2e: " and the test names, with the cause, the command, the run's link and the logs. Two tests that fail for the same cause share one ticket. The open tickets put the epic back In progress; once they merge the epic waits again and the integrator runs again.
- **Closing by hand:** you can close an epic that waits. It is refused, with a link to the run, while its last finished e2e run failed and the project still has an e2e command. A later run that didn't run, or that failed without a verdict, doesn't block.

- **When:** the move that puts the epic in Done, or in Waiting for your check, because its last ticket reached Done. Closing an epic that waited for your check doesn't start a second one.
- **Caps:** the usual ones (agent tasks at once, the cap across projects, GitHub's API limit, the spend cap, the quota reserve, pause). When one holds it, the epic's status line reads "Integrator waits: cap" and a comment says which cap; the next scheduler pass (any dispatch event) tries again.
- **Skipped:** no e2e command set, builds off, or one already running for the epic. Logged as `integrator skipped` (component `runs`).
- **Limits:** read-only, 30 turns, 45 minutes, never retried. A failed task flags the epic Needs-you with its reason.

**How to use:** set the project's E2E command (Project settings → Defaults, or MCP `set_setting` `e2eCommand`); nothing else to do. Read the result in the epic's comments, and its bug tickets inside the epic; a waiting start shows on the epic's status line.

**Not yet:** the executor gives the `integrate` step no shell until its profile and workflow list it (kept paths, Andy's change), so for now each task reports "didn't run" with a `missing_tool` blocker, and each finished epic in a project with an e2e command waits for you to close it.
