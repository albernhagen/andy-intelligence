---
title: The first fill drafts empty sections with a read-only agent task, started once per project by the system
status: proposed
date: 2026-12-13
---

# 0297 — First fill: an agent drafts every empty section

AI-741, epic AI-737. Builds on ADR-0272 (sections read from the repo) and ADR-0286 (pending changes sent as one docs PR).

## Context

A new or managed project's Product and Architecture pages start mostly empty. Andy should not write every section by hand when the repo, its brief, its architecture docs and its ADRs already say most of it.

## Decision Outcome

- A new project-level agent task step, `first-fill` (procedure `platform/procedures/first-fill.md`, result schema next to it). Read-only (the executor's default for an unlisted step: Read, Glob, Grep), strong tier, 60 turns, 45 minutes, never retried.
- **Automatic, once per project.** After a commit to a project's default branch (the GitHub push webhook), the control plane checks the project: no first fill recorded, not paused, a repo. It reads both pages fresh and lists the empty sections: a file or heading under `docs/` with no text (missing, or only blank lines) and no pending change. Folders (decisions) are never drafted. None empty: it records that and never checks again. Some empty: it starts one task as `system`, and records its run (`Project.firstFill`). A refusal (one in flight, the project's agent-tasks-at-once dial, the global cap, the spend caps on a paid route) records nothing, so the next commit tries again. Managed projects get it the same way.
- **By hand.** The pages offer "Draft empty sections" while sections are empty, and "Start again" with the reason when the last task failed. MCP `start_first_fill` does the same. Owner only (`edit_sections`, then `start_run`).
- **`system` may start only this step.** `requestProjectTask` accepts the `system` actor for `first-fill` alone; every other start is the owner's. The actor is set by code, never by a request.
- **Result.** The checked result (`FirstFillOutput`) is stored by `SectionEditService.fill`: a draft becomes a pending change (source `first_fill`) only for a section that is still empty on the default branch and has no pending change; the rest are skipped and named in the run's summary. Nothing is sent: the drafts wait on the pages for Andy's Send, which opens the usual docs PR (ADR-0286). So agent text reaches the repo only after Andy has read it on the page and pressed Send, and a system-started fill never publishes an owner's unsent edits (Andy chose this, Dec 19).
- The pages show the last task: running, or failed and why (`SectionsView.firstFill`, from the run).

## Consequences

- Agent text now reaches the control plane's pending-change store, and the repo only through Andy's Send. It is untrusted: the procedure treats repo text as data, the drafts never replace text, and Andy reads them on the page before sending. See `docs/security/sections.md` and R-AI-741.
- A push to a project's default branch costs a section read until the project's first fill is recorded; then nothing.
