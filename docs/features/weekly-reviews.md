# Weekly reviews

Once a week every project with the switch on gets a read-only review of its repo, and the result is stored as that week's run in the [system review record](system-review-record.md) (AI-588, ADR-0221). Managed projects get it with no step.

| Type         | Status        | What it checks                                                                                                                                                                  |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture | Runs          | Code against its architecture docs, ADRs and `AGENTS.md`: drift, missing ADRs, vendor details leaking past ports, layering, stale docs                                          |
| Design       | Runs (AI-589) | Screens against the repo's own UX rules (design file, `AGENTS.md`), from the latest main renders: actions, status, links, phone, a11y                                           |
| Product      | Runs (AI-590) | What shipped and what is stuck against the brief and roadmap: goals with no work, scope drift, stale milestones, stuck work; no brief: not applicable, with the step to add one |

| Term           | Meaning                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| Week           | Monday 00:00 UTC to Sunday; one run per type per week                                                        |
| Not applicable | The repo has nothing to review against (e.g. no architecture docs); the run says what to add, spends nothing |
| Screens        | Design only: the UI check's cached renders of the default branch, else committed snapshots, else the code    |

**Model (AI-1046, ADR-0384):** the project's Weekly reviews group on Models, Frontier (Fable) unless the project changes it; the system security review and the [weekly summary](weekly-summary.md) use the same group. PR reviews and post-deploy checks stay in Reviewing.

**When:** a check every 6 hours starts each due review. **Caps:** 2 tries per project and type a week, 5 starts per check across projects, 80 turns per task, plus the project's agent-tasks-at-once dial and spend caps.

**Summary (AI-593):** once the week's reviews land, a [weekly summary](weekly-summary.md) is written from them.

**Finished milestones (AI-770, ADR-0271):** each review's input names the approved milestones whose epics all reached Done since that type's last run (or the last 7 days), at most 5, with their outcome and epics. The review checks what they shipped first and its summary opens "Covers milestone …". There is no separate milestone-end review.

**Net code lines (AI-1034, ADR-0432):** the architecture review's summary has one line with the last 7 days' net non-test source lines per package (`packages/<name>`, `apps/<name>`, else the top folder), so the weekly runs show whether the code is shrinking. Each merge's release note stores its lines per package when it merges, from the changed-file list it already reads; the review sums them. A package whose lines couldn't be read says so instead of 0, and merges recorded without counts (a failed read, or before AI-1034) are counted, not guessed. It never raises a finding or blocks anything.

**Design without a UI:** the agent's first check; that week is `not_applicable`, and the next 4 weeks are carried forward without a task before it looks again.

**How it works:** the API checks every 6 hours which weekly reviews are due and starts a read-only agent task for each, within the caps. It stores each result as that week's run in the system review record.

**How to use:** nothing to do. To turn one off: project Settings → Automation → **Weekly architecture review** / **Weekly design review** / **Weekly product review**; MCP `set_setting` `systemReviews` (`project`, `value` e.g. `{"design": false}`). Runs are read on the Reviews page (AI-584); **Run now** there or on its Needs-you row starts this week's review by hand (AI-591, MCP `run_system_review`). A failed or stale type shows in Needs-you ([reviews page](reviews-page.md#in-needs-you)). By hand: follow `platform/procedures/architecture-review.md`, `design-review.md` or `product-review.md`.

**Product (AI-590):** the control plane hands the agent the brief on the default branch, the milestones (outcome, case, epics, when each last shipped), the last 7 days' release notes, tickets idle 14 days or waiting on Andy, and the week's drift: merged PRs that changed code but no Product or Architecture section (at most 20 listed, plus the full count; AI-928). When there is drift the review reports it as one medium finding naming each PR and ticket. Reading them costs two GitHub reads and one capped query per project a week. A brief that can't be read (App not installed, GitHub down) also stores `not_applicable` with the reason; next week tries again.
