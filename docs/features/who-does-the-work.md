# Who does the work

Project default worker (`agent`, `me`, `ask`) unless the ticket picks; refine runs on all, only agent tickets build. Cards and rail: "Mine", "Waiting on you" (Ready or In progress), "Needs a worker"; not inbox items

**How it works:** each ticket stores its worker, or falls back to the project's default worker setting. The API reads it to decide which tickets an agent builds, and the board and rail show the result.

**How to use:** Ticket panel, How it runs: Worker option cards (Agent, Me, Use project default; AI-375); Project settings "Default worker"; MCP `set_worker`, `set_setting` `defaultWorker`
