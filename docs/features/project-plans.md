# Project plans

New projects' milestones wait in Needs-you and settings; approve: one epic each, in order, with the goal as its outcome and its Done-when lines, plus an approved milestone of the same name holding the plan's case (who it serves, expected return, cheapest test; ADR-0149) with the epic attached; reject: reason kept

**Plan with Claude (AI-432, ADR-0179):** when chat is on (runbook [`claude-chat.md`](../runbooks/claude-chat.md)), the setup path's plan step is **Plan with Claude**: Claude reads the brief from the default branch and its milestones arrive in seconds as the proposal. On the approve step, **Ask Claude for changes** updates them in place. MCP `plan_chat` continues the same conversation; `plan_chat_reset` starts it over. Chat off or a failed turn: the step says why and offers the plan agent.

**How to use:** Project plan card → **Start plan-project task**, or MCP `start_plan_project`, has an agent task write the plan; MCP `submit_project_plan`, `approve_project_plan`, `reject_project_plan`; then each epic's tickets: [epic breakdown](epic-breakdown.md)
