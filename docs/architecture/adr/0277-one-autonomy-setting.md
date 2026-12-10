---
title: One Autonomy setting with three levels sets the automation switches, and new projects start on Autopilot
status: proposed
date: 2026-12-10
amends: 0124 (new projects start at `all-clean` instead of `low-risk`), 0247 (Autopilot is the top Autonomy level; its switch stays under Advanced)
---

# 0277 — One Autonomy setting

AI-776, epic AI-764, from the approved AI-765 design. How hands-off a project is depended on seven switches spread over a flat list of thirteen controls. Andy wants to set it once.

## Decision Outcome

| What         | Decision                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Levels       | Manual, Automatic, Autopilot (`ProjectAutonomy`). Each is a set of values for auto-refine, auto-plan, auto-build, merge mode, auto-bump, auto manual updates and Autopilot (`AUTONOMY_SWITCHES`, `packages/domain/src/autonomy.ts`). Manual: refine and plan only, Andy merges everything. Automatic: also builds, Merge when green, bumps and manual updates. Autopilot: Automatic plus Autopilot. |
| Not stored   | The level is read from the switches (`autonomyOf`): the level every switch matches, else Custom based on the nearest level (fewest differences, the less hands-off on a tie). Existing projects show their level with no migration, and the level can't drift from what runs. Largest auto-build size, milestones in order, plan approval and weekly reviews are tuning, not part of a level.       |
| Setting one  | `PUT /api/projects/{id}/autonomy` and MCP `set_autonomy` write every covered switch in one `ProjectService.update`, so one config change that one revert undoes. Owner only (`change_project_settings`). Over MCP a level whose merge mode is looser than the one in force is refused, as `set_merge_mode` (ADR-0124); the settings page may loosen.                                                |
| Builds       | Builds stays the project's pause, outside the level. With Builds off auto-build can't be on (ADR-0063), so it isn't compared and a level leaves it off. Turning Builds on never turns auto-build on: the project reads Custom (auto-build off) until Andy picks the level again, so no build starts on its own without that separate choice.                                                        |
| New projects | Start on Autopilot (Andy: automation by default): `mergeMode` `all-clean` instead of `low-risk`; every other default already matched. Auto-build still waits for Builds and a level pick.                                                                                                                                                                                                           |
| Names        | The level names and their words live only in `AUTONOMY_TEXT`; the web and MCP read them, so a rename is one edit.                                                                                                                                                                                                                                                                                   |

### Consequences

- Good: one choice per project, with what runs and what waits for Andy on each card; single switches stay under Advanced for tuning, and Reset puts a Custom project back on its level.
- Bad: a project with Builds off shows Automatic or Autopilot although nothing builds, and reads Custom right after Builds turns on until the level is picked again; the cards and the Builds switch say so. Reset names what it changes, merge mode included. A new project merges clean PRs on its own once Builds is on.
- Risk: [R-AI-776](../../security/risks/R-AI-776.md).
