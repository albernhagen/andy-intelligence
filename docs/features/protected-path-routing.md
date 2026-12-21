# Protected-path routing

A build can't edit protected paths (workflows, `infra/`, `scripts/`, agent rules; the list is `PROTECTED_GLOBS` in `packages/domain/src/gate.ts`). A ticket whose `touches` are all protected would run a build that changes nothing (AI-832).

- **Refine** sets the worker to `me` and flags the ticket Needs-you ("A step for you") with the reason: a session must do it. Epics, tickets with no `touches`, tickets not yet ready (their own flag stands) and tickets where Andy picked a worker, on the ticket or its epic, are left alone.
- **Auto-build** skips a Ready ticket in that state (`readySkip` returns `protected_only`), which catches one moved straight to Ready. Picking the agent as the worker lets it build anyway.
- One protected path next to an ordinary one still builds.

**The 200-file publish cap:** refine can't count files from `touches`, so `refine.md` tells the agent to split a ticket over the cap, and `build.md` tells a build to stop and report a blocker before it plans more.

**How it works:** refine and auto-build both call `touchesOnlyProtected` (`packages/domain/src/protected-route.ts`) on the ticket's `touches`; the first sets the worker, the second skips the build.

**How to use:** nothing to run. Refine and auto-build apply it; the ticket shows worker "me" and a Needs-you line. To let a build try anyway, pick the agent as the worker.
