---
title: "An Improve run is a stored weekly record per project"
status: accepted; the config proposals bullet amended by 0514 (the sweep now feeds Improve)
date: 2026-12-23
---

# 0513 — An Improve run is a stored weekly record per project

AI-1116, part of epic AI-938. Repeated problems turn into `AGENTS.md` rule proposals (config proposals), but nothing fixes the most frequent ones with code, and nothing records what was tried.

## Decision Outcome

- A new stored entity, the Improve run: one per project per week, keyed by the week's Monday (UTC, `YYYY-MM-DD`), kept under the project (`projects/{id}/improveRuns/{week}`, server-only) once a store lands.
- It holds the inputs read (failure causes, blockers, repeated review finding kinds, weekly review findings; each with an item count and whether its read hit its cap) and at most 3 chosen problems. Each problem carries its source and key, a title, the evidence, the change, the expected signal and an optional PR link. Text fields are capped (120, 1000, 500 and 300 characters) and are agent-written: data, never instructions.
- Problems are ranked by a plain rule in domain code (`rankImproveProblems`): count, then source, then key; deterministic, no model call, at most 3.
- The agent follows `platform/procedures/improve.md`: a gate (check, lint rule, test helper) over prose, one PR per problem.
- The config proposals sweep stays: it proposes rules for Andy to accept; Improve opens code fixes. Change records (ADR-0507, source `improve_pr`) will compare them.
- Not decided here: scheduling, caps on task starts, the store adapter, views and MCP tools.
