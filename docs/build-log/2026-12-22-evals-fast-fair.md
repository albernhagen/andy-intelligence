# 2026-12-22: Task eval runs fast and fair (AI-1154)

**Why runs took 47 to 69 minutes and passed at most 1 of 5:** cases ran one at a time; PR runs started for changes they never read; any reported blocker failed a case, and agents report sandbox problems at the cases' Dec 8 to 10 commits (`scripts/` git tests, CODEOWNERS unreadable) even when the judge found the work right; the graders' full checks hit the same problems; build-ai-787's hidden tests import functions only its fix added.

**Done (ADR-0482):** cases start at once within the agent-task caps; only PRs changing build, refine or fix procedures or schemas start runs; graders decide, blockers are recorded; cases name scoped `checks` (checked to pass at each known-good commit in about 1.5 minutes, and the fix case's red commit fails on its glossary lint error); 787's hidden tests and 773's second criterion dropped. Not verified live yet: the next run after merge shows it.

- Review fix: a waiting case is claimed in the run record before its task starts, so two case ends at once start it once (test reproduces the double start on the earlier code). R-AI-1154 records what no longer starts a PR run.
- Second review fix: a claim (no task yet) no longer counts as a running case when another case hits the cap, so two claims can't wait on each other; tests cover stale and fresh claims. aliasEvalView tests moved to their own file (test file line cap).
