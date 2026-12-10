# 2026-12-10: Task eval runner (AI-700)

**What:** first slice of the tiny task eval Andy chose on Dec 9 (AI-672 spike, `docs/spikes/AI-672.md`): up to 5 past tickets replayed as real build, refine and fix tasks, on the subscription only, run by hand.

**Changes:** a task eval run (`taskEvals/{id}`) starts its cases one at a time through the normal control-plane run path, at each case's base commit; the executor checks out that commit, never publishes, and refuses a commit off the default branch's history. Each case records pass/fail, cost estimate, turns, capped and blocked. The run stops at the 80% quota reserve and lists the cases it skipped. A route that bills per use is refused. Settings → Models → Task evals; MCP `task_evals`, `start_task_evals` (ADR-0245).

**Next:** AI-701 graders and stored baseline, AI-702 the 5 cases, AI-703 runs on a model alias switch.
