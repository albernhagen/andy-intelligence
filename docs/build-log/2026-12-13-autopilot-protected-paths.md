# 2026-12-13: On Autopilot, fewer agent PRs wait for Andy (AI-836)

**What:** 40 of the last 50 merged PRs touched a path the gate holds for Andy, mostly ADRs, security docs, contracts and MCP tools. Andy chose: on Autopilot only the core list (CI, every script and procedure, credentials, sign-in, project settings, gate and merge rules, agent rules, infra, data rules, tooling) holds an agent PR; off Autopilot the full list stays. Kept paths also drop the merge rule's documents, the coordinator procedure and evals (ADR-0296, R-AI-836). Expected: 25 of 50 held on Autopilot.

**Next:** `claude-executor.yml` still holds most kept-path PRs (8 of 17); only splitting that workflow would change it.
