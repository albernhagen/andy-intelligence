---
title: One MCP tool sets every setting by name, and settings parity is checked per setting
status: proposed
date: 2026-12-10
amends: 0148 (settings parity is per setting, not per tool name), 0277 (`set_autonomy` is now `set_setting` `autonomy`)
---

# 0278 — One MCP settings tool

AI-780, epic AI-764. MCP had 159 tools, 31 of them one `set_*` per setting. Each new setting added a tool, a description and a parity entry. Andy's rule stays: MCP can do what the web does; it just does it through fewer, general tools.

## Decision Outcome

| What       | Decision                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tool       | `set_setting` (`setting`, `value`, `project`, `reason`) replaces 31 tools: every project switch, project and global spend caps, the daily digest, the five routing setters and the two platform files setters. `get_project_settings` stays the read.                                                                                            |
| Names      | A project setting's name is its `get_project_settings` field (`autoBuild`, `mergeMode`, …); others are named for what they set (`globalSpendCaps`, `tierRoutes`, `baselineItem`). The catalog is `apps/api/src/mcp/settings-catalog.ts`: per setting its scope (project, global or either), value schema, one line of text and the service call. |
| Checks     | Each entry calls the same service the old tool called, so the same checks hold: owner only, merge mode (and an Autonomy level's merge mode) only tightens over MCP, project spend caps stay under the global ones, routes must run. An unknown name, a bad value or the wrong scope is refused with the valid names or values.                   |
| Access     | Without `project` it is a cross-project call (`CROSS_PROJECT_TOOLS`); only global settings run then, each owner-only through its service. With `project`, the project is checked like every tool.                                                                                                                                                |
| Parity     | `ParityEntry.settings` names the settings an action's routes write. `parity.test.ts` fails when a `ProjectSettings` field (what the web's PATCH accepts) has no `set_setting` entry, unless it is on `WEB_ONLY_SETTINGS` (Builds, ADR-0063; the retired `autoMerge`, ADR-0134), and when a catalog setting belongs to no action.                 |
| Not folded | Ticket and milestone actions that happen to start with `set_` (`set_worker`, `set_executor`, `set_ticket_parent`, `set_epic_milestone`, `set_milestone_status`), the logo upload and `set_config_change_scope` (acts on one proposal) stay their own tools.                                                                                      |

### Consequences

- Good: 31 tools become one; a new setting is a catalog entry, and parity fails until it has one.
- Bad: a caller must read the setting's Value line to shape `value`; a nested value (routing, spend caps) is less self-describing than separate tool fields.
- Risk: [R-AI-780](../../security/risks/R-AI-780.md).
