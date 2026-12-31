# Integrator

When every ticket of an epic has merged, the system starts one integrator task on the epic (AI-857, ADR-0352). It runs the project's e2e command (`e2eCommand`) on the latest default branch and comments the result on the epic: "Integrator: the e2e command passed", "failed" or "didn't run".

- **When:** the move that puts the epic in Done, or in Waiting for your check, because its last ticket reached Done. Closing an epic that waited for your check doesn't start a second one.
- **Caps:** the usual task caps, quota reserve and pause. One that holds it shows "Integrator waits: cap" on the epic, with a comment naming it; the next scheduler pass tries again.
- **Skipped:** no e2e command set, builds off, or one already running for the epic. Logged as `integrator skipped` (component `runs`).
- **On fail** (AI-858, ADR-0367): one bug ticket per cause in the epic's Backlog, "E2E fails: <tests>", with the log and the run's link; at most 10. The epic can't close until a later run passes (moving it to Done is refused with the run's link; you can force it once its tickets are Done); that run starts when the bug tickets merge.
- **On pass:** the epic is marked Done, even one waiting for your check.
- **Limits:** no edit tools, 30 turns, 45 minutes, never retried. A failed task flags the epic Needs-you with its reason.

**How it works:** when an epic's last ticket reaches Done, the API starts one integrator agent task. It runs the project's `e2eCommand` on the default branch and comments the result on the epic. The command runs in the same sandbox as a build (AI-1307, ADR-0638): no network but the package registries, no credentials, nothing pushed. The executor checks the command again before the task starts and installs dependencies as for a build.

**How to use:** set the project's E2E command (Project settings → Defaults, or MCP `set_setting` `e2eCommand`); nothing else to do.

**Browser tests:** when the repo's lockfile has `@playwright/test`, the executor installs the matching Chromium before the task starts (AI-1469, ADR-0738), so a Playwright suite runs. For project `AI` the command is `pnpm --filter @andy/web screenshots`.

**Limits of the sandbox:** the e2e command can't download anything but packages from the registries, so a suite that needs Firefox or WebKit, or calls other hosts, fails. The task then reports "didn't run" with a blocker naming what was missing, rather than opening bug tickets. The same happens when the browser couldn't be installed.
