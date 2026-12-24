# Protected-path routing

A build can't edit protected paths (workflows, `infra/`, `scripts/`, agent rules; the list is `PROTECTED_GLOBS` in `packages/domain/src/gate.ts`). A ticket whose `touches` are all protected would run a build that changes nothing (AI-832).

A build also can't edit a kept path (the paths only Andy merges: `KEPT_PATHS` in `packages/domain/src/merge-paths.ts`, ADR-0124). A ticket whose `touches` name even one kept path would ship a PR that can never meet its criteria: the build skips that file, the adversarial review blocks, and fix tasks give up (AI-1035).

- **Refine** sets the worker to `me` and flags the ticket Needs-you ("A step for you") with the reason: a session must do it. For kept paths the reason ("owner-merge files", the glossary's term) names them (up to five, then a count) and the next step: do it in a session, or split the kept-path part into its own ticket. Refine's result says the same in its notice. Epics, tickets with no `touches`, tickets not yet ready (their own flag stands) and tickets where Andy picked a worker, on the ticket or its epic, are left alone.
- **Auto-build** skips a Ready ticket in either state (`readySkip` returns `protected_only` or `kept_paths`), which catches one moved straight to Ready. A `kept_paths` ticket also gets worker `me` and the same Needs-you reason, once, so clearing the flag doesn't bring it back. Picking the agent as the worker lets it build anyway: when Andy (not the system) picks it on a ticket carrying this route's own flag, the flag clears and the dispatcher considers the ticket. If something else still stops the build (archived, no size, and so on), the worker answer carries `blocked` with the reason, the ticket page shows it under the worker control, and a "Build still waits" comment is added.
- One protected path next to an ordinary one still builds, unless that path is also kept.

**The 200-file publish cap:** refine can't count files from `touches`, so `refine.md` tells the agent to split a ticket over the cap, and `build.md` tells a build to stop and report a blocker before it plans more.

**How it works:** refine and auto-build both call `touchesOnlyProtected` and `keptTouches` (`packages/domain/src/protected-route.ts`) on the ticket's `touches`; the first sets the worker, the second skips and flags the build. A touch matches a kept path when the path, or the glob as written, fits a `KEPT_PATHS` pattern; a broad glob such as `platform/**` is not expanded.

**How to use:** nothing to run. Refine and auto-build apply it; the ticket shows worker "me" and a Needs-you line. To let a build try anyway, pick the agent as the worker.
