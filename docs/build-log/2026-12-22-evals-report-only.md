# 2026-12-22: Task evals report without holding PRs (AI-1146)

**Decision (Andy, Dec 22):** keep task eval runs and their score on PRs, but stop the required `task-evals` check from holding PRs until the evals are fast and reliable. Runs that day took 47 to 69 minutes, queued one PR at a time, and passed at most 1 of 5 cases. ADR-0480; `TASK_EVALS_HOLD_PRS` turns holding back on, after Andy is asked again.
