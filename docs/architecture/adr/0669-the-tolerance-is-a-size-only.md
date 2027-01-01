---
title: The Tolerance is a size only; its risk and confidence settings are removed
status: proposed (AI-1369; accepted when its PR merges); amended by 0778 (drop and Restore removed)
date: 2026-12-30
amends: 0428 (Autopilot takes recommended answers on tickets within the project's Tolerance)
---

# 0669 — The Tolerance is a size only

AI-1369. Since ADR-0663 the Tolerance's risk and confidence parts gate nothing: Autopilot's answers no longer depend on a ticket's scores, and the weekly Tolerance check lowers only the size. The two settings were still stored, shown on the settings screen and listed by MCP, so they looked like controls that did something.

## Decision Outcome

| What             | Decision                                                                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data model       | `Project` loses `toleranceRisk` and `toleranceConfidence`. A Tolerance (`ToleranceLevel`, as a drop stores it in `previous` and `lowered`) is `{ size }` only. The Tolerance is the project's `autoBuildMaxSize`.    |
| Stored records   | No migration. A stored project or drop that still holds the old values parses: the schemas drop unknown fields on read, and the next write of the document leaves them out.                                          |
| Restore          | Restore on an open `tolerance_lowered` row sets back the size from before the drop, also for a drop stored with the old parts.                                                                                       |
| Settings and MCP | The settings screen shows only the size control; the Tolerance line reads "Size up to M" or "Any size". `get_project_settings` no longer lists the two settings, and `set_setting` refuses them as unknown settings. |
| Unchanged        | Ticket risk and confidence scores (refine still sets them and the UI shows them), auto-build's size limit, the weekly check's size lowering, and how Autopilot picks answers (ADR-0663).                             |

### Consequences

- Good: the Tolerance shows only what limits work, and one less pair of settings to keep in step across contracts, MCP and the UI.
- Bad: stored project documents keep the two old fields until their next write; nothing reads them.
