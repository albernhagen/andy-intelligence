# Project agent tasks

Andy starts plan-project (milestones for a new project) as an agent task. It runs read-only on the project's repo, one per project at a time; its result is stored as a submitted one: the plan waits for approval in Needs-you. Shape an idea (the `ideate` task and chat) was removed by AI-779 (ADR-0336): new ideas go through Plan this change.

**How to use:** Project settings → Project plan → **Start plan-project task**; MCP `start_plan_project` (`project`), with the same caps and refusals as the route (AI-320); or `POST /api/projects/<id>/plan/agent-task`; see [project plans](project-plans.md)
