# Weekly reviews

Once a week every project with the switch on gets a read-only review of its repo, and the result is stored as that week's run in the [system review record](system-review-record.md) (AI-588, ADR-0221). Managed projects get it with no step.

| Type         | Status          | What it checks                                                                                                                         |
| ------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture | Runs            | Code against its architecture docs, ADRs and `AGENTS.md`: drift, missing ADRs, vendor details leaking past ports, layering, stale docs |
| Design       | Runs (AI-589)   | Screens against the repo's own UX rules (design file, `AGENTS.md`), from the latest main renders: actions, status, links, phone, a11y  |
| Product      | Coming (AI-590) | What shipped against the brief                                                                                                         |

| Term           | Meaning                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| Week           | Monday 00:00 UTC to Sunday; one run per type per week                                                        |
| Not applicable | The repo has nothing to review against (e.g. no architecture docs); the run says what to add, spends nothing |
| Screens        | Design only: the UI check's cached renders of the default branch, else committed snapshots, else the code    |

**When:** a check every 6 hours starts each due review. **Caps:** 2 tries per project and type a week, 5 starts per check across projects, 80 turns per task, plus the project's agent-tasks-at-once dial and spend caps.

**Design without a UI:** the agent's first check; that week is `not_applicable`, and the next 4 weeks are carried forward without a task before it looks again.

**How to use:** nothing to do. To turn one off: project Settings → Automation → **Weekly architecture review** / **Weekly design review**; MCP `set_system_review` (`project`, `type`, `enabled`). Runs are read on the Reviews page (AI-584). By hand: follow `platform/procedures/architecture-review.md` or `design-review.md`.
