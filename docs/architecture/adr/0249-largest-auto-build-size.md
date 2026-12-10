---
title: "Largest auto-build size: a project setting that limits auto-build by ticket size"
status: proposed
date: 2026-12-10
amends: 0063 (auto-build), 0079 (dispatch decisions)
---

# 0249 — Largest auto-build size

AI-725. Auto-build (ADR-0063) is all or nothing: on, it starts every Ready ticket an agent builds. Project AI has had it off since Dec 1, so 75 of 81 PRs Dec 7 to Dec 10 came from Claude Code threads. A trial needs auto-build on for small tickets only.

## Decision Outcome

| Topic       | Decision                                                                                                                                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setting     | `Project.autoBuildMaxSize`: `S`, `M`, `L` or null (default, any size; older documents read null). Web: Project settings → Automation → **Largest auto-build size**. MCP: `set_auto_build_size`, `get_project_settings`. Logged in the config change log. |
| Rule        | With a limit set, the build dispatcher (and the digest's next-up dry run, which shares `readySkip`) passes over a Ready ticket above the limit or with no size. Unsized tickets wait because their size is unknown.                                      |
| Not held    | Andy's own start, sync and fix runs, and refine. The setting never turns auto-build on.                                                                                                                                                                  |
| Status line | While auto-build is on, a held Ready ticket reads "Ready · auto-build skips it: …", web and MCP `status`.                                                                                                                                                |
| Decision    | `size_held` when held tickets are the only reason nothing started.                                                                                                                                                                                       |
| Managed     | A control-plane setting per project, so every managed project has it; nothing in their repos changes.                                                                                                                                                    |

### Consequences

- Good: auto-build can be trialled on S tickets and widened a step at a time.
- Good: default any size, so no project's behaviour changes until a limit is set.
- Bad: a held ticket waits until Andy starts it or raises the limit; the status line says which.
