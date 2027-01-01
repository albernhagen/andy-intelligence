---
term: Improve run
order: 9.5
---

Once a week per project, an agent reads the project's repeated problems (failed agent tasks, blockers, repeated review findings) and opens at most 3 PRs that fix their causes, preferring a check over a written rule (ADR-0513). Repeated problems the sweep finds wait for the next one (ADR-0514). It also brings the `CLAUDE.md` and `AGENTS.md` files up to date, in a PR of its own (ADR-0792).
