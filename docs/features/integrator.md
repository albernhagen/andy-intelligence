# Integrator

When the last ticket of an epic merges, the system starts one integrator task on the epic (AI-857, ADR-0352). It runs the project's e2e command (`e2eCommand`) on the latest default branch and reports pass or fail. The task is a run on the epic (step `integrate`), read-only, routed on the fast tier, with 30 turns and a 45-minute deadline. The result is the run's summary ("Integrator: e2e passed" or "Integrator: e2e failed", then the agent's summary) and a comment on the epic. It is never retried on its own; a task that fails flags the epic Needs-you like any failed task.

"Last ticket merges" means the epic's stage just moved to Done, or to Waiting for your check (`needsCheck` on), because its last counted ticket reached Done. The epic-stage sync (ADR-0164) calls the integrator on that write, once per epic.

**Caps.** It starts under the same caps as a post-deploy check: the project's agent tasks at once, the cap across projects, the quota brake and reserve, the spend cap, GitHub's API limit, and auto-build paused. When one of these blocks the start, the epic stores the start as waiting (`queuedStep: "integrate"`), gets one comment "The integrator waits: cap (why)", and its status line reads "Integrator waits: cap". Every scheduler pass (each dispatch event) tries it again first, with the queued starts (ADR-0298), and clears the wait once it starts. Any other refusal (no route, builds turned off since) clears the wait and leaves a comment saying why.

**Skipped:** a project with no e2e command (its settings already show `e2e command missing`), a project with builds off, and an epic that already has an integrator waiting or in flight.

**Not yet running the command.** The cloud executor runs `integrate` under its read-only default (`unlistedStep`: Read, Glob, Grep; no shell), so today the agent reports `fail` with a `missing_tool` blocker. Running the command needs an `integrate` entry in `platform/executor/profile.json` and the executor workflow, a kept path only Andy changes (R-AI-857).

**How to use:** set Project settings → Defaults → **E2E command** (MCP `set_setting` `e2eCommand`). Merge an epic's tickets; the epic's comments and its task list show the integrator's result.
