# Project plans

New projects' milestones wait in Needs-you and settings; approve: one epic each, in order, with the goal as its outcome and its Done-when lines, plus an approved milestone of the same name holding the plan's case (who it serves, expected return, cheapest test; ADR-0149) with the epic attached; reject: reason kept

**Plan with Claude (AI-432, ADR-0179):** when chat is on (runbook [`claude-chat.md`](../runbooks/claude-chat.md)), the setup path's plan step is **Plan with Claude**: Claude reads the brief from the default branch and its milestones arrive in seconds as the proposal. On the approve step, **Ask Claude for changes** updates them in place. MCP `plan_chat` continues the same conversation; `plan_chat_reset` starts it over. Chat off or a failed turn: the step says why and offers the plan agent.

**Questions (AI-486, ADR-0195):** a draft (agent or chat) asks up to 10 open decisions, each **Required** or **Optional**, with context, options and a recommendation the plan already uses. They show on the plan's card (inbox, settings, approve step). Click an option or type an answer; answering the last required one redrafts the plan with every answer (a Claude chat turn when chat is on, else a plan-project task). With answers and no required one open, **Redraft with answers** does it by hand. Approve any time: unanswered ones keep the recommendation. MCP: `answer_plan_question`, `redraft_project_plan`; `list_needs_me` lists the questions.

**How to use:** Project plan card → **Start plan-project task**, or MCP `start_plan_project`, has an agent task write the plan; MCP `submit_project_plan`, `approve_project_plan`, `reject_project_plan`; then each epic's tickets: [epic breakdown](epic-breakdown.md)
