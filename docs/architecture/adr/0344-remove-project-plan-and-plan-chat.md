---
title: Remove the project plan, its chat and its questions; the first plan is a plan change
status: accepted
date: 2026-12-20
supersedes: 0179 (plan chat), 0195 (project plan questions), 0254 (a project plan adopts existing milestones)
amends: 0149 (a milestone's case is set on the milestone, no longer by a plan), 0171 (one chat step fewer), 0311 (the plan change is the only way to plan milestones)
---

# 0344 — Remove the project plan, its chat and its questions

AI-961, epic AI-764 (Simplify the product around steering). A new project had its own planning flow: the setup path's plan step (a plan chat, or a `plan-project` agent task), the plan's questions and redrafts, and an approve step that created one epic and one milestone per planned item. Plan this change (AI-774, ADR-0311) does the same from the Product page for every project, new or old: it drafts milestones, epics and first tickets from the edits, asks its questions, and approval creates the milestones approved. Two planning flows were one too many.

## Decision Outcome

- **The project plan goes from the web, API and MCP.** The setup plan step's chat and agent start, the approve step, the settings page's Project plan card, the roadmap's Plan this project, the inbox's plan rows; `…/plan`, `…/plan/decision`, `…/plan/agent-task`, `…/plan/answers`, `…/plan/redraft`, `…/plan/chat`, `/api/project-plans/waiting`; MCP `submit_project_plan`, `approve_project_plan`, `reject_project_plan`, `redraft_project_plan`, `answer_plan_question`, `plan_chat`, `plan_chat_reset`, `start_plan_project`. The daily digest and `list_needs_me` no longer list plans; their waiting email is gone.
- **The setup path has one plan step.** "Plan the first change" sends Andy to Plan this change on the Product page; it is done once a milestone is approved (a plan change's, or one from before this path). The separate approve step is gone. Approving no longer opens the architecture PR; the Architecture page and `seed_architecture` do.
- **Stored data still reads.** `plan-project` and `plan-chat` stay in `RunStep` and are retired (`RETIRED_STEPS`), so old runs and routing configs load. A project storing `projectPlan` or `planChat` loads with the fields dropped.
- **The executor keeps its `plan-project` entry for now.** `platform/procedures/plan-project.md`, its schema and the executor profile's entry are kept paths Andy merges; nothing starts the step, and a follow-up (AI-1004) removes them with `draft-brief`'s.
- **Autopilot's epic-breakdown rule (ADR-0268) is unchanged.** Breakdowns now come from auto-plan after a plan change; the rule reads the breakdown, not where its epic came from. Autopilot never decided project plans, and never approves a plan change.

## Consequences

- One agent task start, one chat step, eight MCP tools, ten routes, two setup cards and a settings card fewer.
- A new project plans the way every project re-plans: edit the Product page, then Plan this change.
- New epic in the New dialog is removed separately (AI-1005).
