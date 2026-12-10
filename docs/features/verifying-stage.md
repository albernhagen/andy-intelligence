# Verifying stage

A stage between Ready for review and Done for every project whose deploy kind is not `none` (ADR-0114, AI-181). A merge deployed the change; Verifying holds the ticket until the verify task (AI-188: M6.7) checks it. No per-project opt-out.

- **On.** One system-wide switch, `VERIFYING_SWITCH` in `packages/domain/src/verifying.ts`, is `true` since AI-188: M6.7: Verification run (runbook `verification.md` turns it off). Off: every merge → Done, as before.
- **Post-deploy check** (AI-188, ADR-0159; called the verify task before AI-692): when a deploy to the first environment (dev for `dev-and-prod`, else prod) finishes, one read-only agent task checks the Verifying tickets its commit contains against the deployed URL. Pass → Done; fail → the evidence as a comment, then a fix build or Needs-you (below). A failed deploy sends its tickets back to In progress with Needs-you; the next good deploy that contains a sent-back ticket's merged PR moves it back to Verifying, unflagged, and checks it (AI-628). Held at caps, quota or pause until a task ends.
- **Fix loop** (AI-458, ADR-0184): while the project has builds and auto-build on and isn't paused, a failed ticket an agent builds goes back to Ready without Needs-you, with a comment "Fix task queued (1 of 2)". Its next build gets the failed criteria and evidence as untrusted data, opens a PR through the normal gate, and the deploy is verified again. After 2 queued fixes, or when the project doesn't build on its own: In progress with Needs-you. Andy moving the ticket to Ready himself starts a new count.
- **On a merge** (switch on, project deploys): → Verifying, unless every changed file is under `docs/`, under `infra/` or a `.md` file (the paths `deploy.yml` skips) → Done. An unreadable file list → Verifying.
- **Exits:** Done (verified), or In progress (failed): flagged Needs-you, or on to Ready when a fix is queued. Nothing else.
- **2 hours:** a ticket still in Verifying 2 hours after it entered is flagged Needs-you, with a comment. One check per entry, on the run watchdog's Cloud Tasks queue.
- **Board:** a Verifying lane before Done, only for projects that deploy (or while a ticket is in it). Dashboards, roadmap and What's new count Verifying as "in review".

**How to use:** nothing to set. Andy can drag a ticket into or out of Verifying; MCP `move_ticket` steps Ready for review → Verifying → Done.
