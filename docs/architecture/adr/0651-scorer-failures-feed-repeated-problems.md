---
title: Failed scorer grades are a cause in Find repeated problems
status: proposed (AI-1259; accepted when its PR merges)
date: 2026-12-29
amends: 0186 (agent-task config proposals), 0606 (scorers)
---

# 0651 — Failed scorer grades are a cause in Find repeated problems

AI-1259. "Find repeated problems" (ADR-0186) picks a fixed cause from each ended agent task's status, metrics and cost. It can't see wasted turns or skipped steps. Scorers (ADR-0606) now grade a sample of tasks, and their grades sit on the same task records.

## Decision

- **Causes:** three more task causes, one per scorer: `failed-code-quality`, `failed-efficiency`, `failed-procedure`. A task counts once for each scorer whose grade has `passed` false. The same rule as the other causes applies: 3 distinct tasks of one step in 30 days, after Andy's last decision on that kind. The rule text per cause is fixed.
- **Evidence:** a task proposal gains `examples` (default empty): for a scorer cause, up to 3 failed grades' reasoning, flattened to one plain line by the filter used for review finding titles and cut to 200 characters. It never enters `proposedText`, the PR check's answer, an `AGENTS.md` PR or a platform ticket. Improve gets it inside its untrusted data block, as it gets finding titles.
- **Caps:** no new reads or model calls; grades come with the 200 task records already read. Decision lookups stay one per repeated kind; their cap rises from 108 to 162 so it still covers every counted step times every cause.

## Consequences

- Scorer failures reach Improve as repeated problems. Turning them into procedure or rubric changes is left to the self-improvement work.
- Model-written reasoning is shown to Andy and passed to Improve as quoted data ([R-AI-1259](../../security/risks/R-AI-1259.md)).
- A change record for a scorer cause measures it over every task of the step, sampled or not, so its share depends on the sample rate staying the same across the window.
