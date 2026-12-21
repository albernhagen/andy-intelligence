# Protected-path routing

A build can't edit protected paths (workflows, `infra/`, `scripts/`, agent rules; the list is `PROTECTED_GLOBS` in `packages/domain/src/gate.ts`). A ticket whose `touches` are all protected would run a build that changes nothing (AI-832).

- **Refine** sets the worker to `me` and flags the ticket Needs-you ("A step for you") with the reason: a session must do it. Epics, tickets with no `touches` and tickets where Andy already picked a worker are left alone.
- **Auto-build** skips a Ready ticket in that state (`readySkip` returns `protected_only`), which catches one moved straight to Ready. Picking the agent as the worker lets it build anyway.
- One protected path next to an ordinary one still builds.

Not covered: the 200-file publish cap. Refine can't count files from `touches` (at most 20 entries); the procedures (`platform/procedures/build.md`, `refine.md`) need a session to add the cap and a split rule.

**How it works:** refine and auto-build both call `touchesOnlyProtected` on the ticket's `touches`; the first sets the worker, the second skips the build.

**How to use:** nothing to run. Refine and auto-build apply it; the ticket shows worker "me" and a Needs-you line. To let a build try anyway, pick the agent as the worker.
