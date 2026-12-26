# Who does the work

Project default worker (`agent`, `me`, `ask`) unless the ticket picks; refine runs on all, only agent tickets build. Cards and rail: "Mine", "Waiting on you" (Ready or In progress), "Needs a worker"; not inbox items

**How it works:** each ticket stores its worker, or falls back to the project's default worker setting. The API reads it to decide which tickets an agent builds, and the board and rail show the result.

**Picking the agent on a flagged ticket:** when Andy picks the agent as the worker on a ticket the old session route flagged, the flag clears. Nothing sets that flag now: agent-doable work stays the agent's (AI-1253). If something else still stops the build, the answer carries a `blocked` reason and a "Build still waits" comment is added. Details: [protected-path-routing.md](protected-path-routing.md).

**How to use:** Ticket panel, How it runs: Worker option cards (Agent, Me, Use project default; AI-375); Project settings "Default worker"; MCP `set_worker`, `set_setting` `defaultWorker`
