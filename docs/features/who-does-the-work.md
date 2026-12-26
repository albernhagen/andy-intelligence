# Who does the work

Project default worker (`agent`, `me`, `ask`) unless the ticket picks; refine runs on all, only agent tickets build. Cards and rail: "Mine", "Waiting on you" (Ready or In progress), "Needs a worker"; not inbox items

**How it works:** each ticket stores its worker, or falls back to the project's default worker setting. The API reads it to decide which tickets an agent builds, and the board and rail show the result.

**Picking the agent on a flagged ticket:** when Andy picks the agent as the worker on a ticket the old session route flagged, the flag clears. Nothing sets that flag now: agent-doable work stays the agent's (AI-1253). If something else still stops the build, the answer carries a `blocked` reason and a "Build still waits" comment is added. Details: [protected-path-routing.md](protected-path-routing.md).

**A session holding a ticket (AI-1267):** a session building a ticket by hand sets its worker to `session`. No build or stall restart starts; it counts with the agents' work, never Andy's or Needs-you; it reads "A session is building it". The pick clears when its PR merges or it is Done. Not on epics or as a default.

**How to use:** Ticket panel, How it runs: Worker option cards (Agent, Me, Use project default; AI-375; "A session" read-only, with "Hand back to the agent"); Project settings "Default worker"; MCP `set_worker` (`agent`, `me`, `session`, null), `set_setting` `defaultWorker`
