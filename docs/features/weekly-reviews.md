# Weekly reviews

Once a week every project with the switch on gets a read-only review of its repo, and the result is stored as that week's run in the [system review record](system-review-record.md) (AI-588, ADR-0221). Managed projects get it with no step.

| Type            | Status         | What it checks                                                                                                                                                                  |
| --------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture    | Runs           | Code against its architecture docs, ADRs and `AGENTS.md`: drift, missing ADRs, vendor details leaking past ports, layering, stale docs                                          |
| Design          | Runs (AI-589)  | Screens against the repo's own UX rules (design file, `AGENTS.md`), from the latest main renders: actions, status, links, phone, a11y                                           |
| Product         | Runs (AI-590)  | What shipped and what is stuck against the brief and roadmap: goals with no work, scope drift, stale milestones, stuck work; no brief: not applicable, with the step to add one |
| Merged PR audit | Runs (AI-1068) | Up to 3 of the week's merged PRs against their tickets: unmet acceptance criteria, out-of-scope changes, docs not shipped, obvious bugs; each finding becomes a ticket in Ideas |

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

**ESLint layers (AI-828):** the starter `eslint.config.js` starts with `layers: []`. When the architecture review finds that in a repo that uses the strict preset, it reports a finding and proposes layers from the architecture doc; the API opens them as one PR by the App (branch `architecture/eslint-layers-...`), writing only the layer entries: file globs, forbidden imports and a one-line message. No PR when the config already names a layer, when the doc's layers can't be mapped to folders (that is its own finding), or while a layers PR is open. A PR that can't open (App missing, GitHub error, 5 an hour) is logged; the review is stored either way.

**Design without a UI:** the agent's first check; that week is `not_applicable`, and the next 4 weeks are carried forward without a task before it looks again.

**How it works:** the API checks every 6 hours which weekly reviews are due and starts a read-only agent task for each, within the caps. It stores each result as that week's run in the system review record.

**How to use:** nothing to do. To turn one off: project Settings → Automation → **Weekly architecture review** / **Weekly design review** / **Weekly product review** / **Weekly merged PR audit**; MCP `set_setting` `systemReviews` (`project`, `value` e.g. `{"design": false}`). Runs are read on the Reviews page (AI-584); **Run now** there or on its Needs-you row starts this week's review by hand (AI-591, MCP `run_system_review`). A failed or stale type shows in Needs-you ([reviews page](reviews-page.md#in-needs-you)). By hand: follow `platform/procedures/architecture-review.md`, `design-review.md`, `product-review.md` or `merged-pr-audit.md`.

**Product (AI-590):** the control plane hands the agent the brief on the default branch, the milestones (outcome, case, epics, when each last shipped), the last 7 days' release notes, tickets idle 14 days or waiting on Andy, and the week's drift: merged PRs that changed code but no Product or Architecture section (at most 20 listed, plus the full count; AI-928). When there is drift the review reports it as one medium finding naming each PR and ticket. Reading them costs two GitHub reads and one capped query per project a week. A brief that can't be read (App not installed, GitHub down) also stores `not_applicable` with the reason; next week tries again.

**Merged PR audit (AI-1068):** the control plane picks at most 3 PRs merged in the last 7 days that are linked to a ticket, uniformly at random (a per-PR Attention score, AI-1016, will weight the pick once it exists), and hands the agent each PR's release note and its ticket (title, body, acceptance criteria, out of scope, touches; capped). No PR merged that week, or none linked to a ticket: the week is stored `not_applicable` and no task starts. The agent stays read-only and returns findings, each naming the merged ticket it is about. When the result lands the control plane files every finding as a ticket in the project's Ideas, titled `Audit of <merged ticket>: <problem>` with `Merged ticket: <key>` in its body, and marks the finding ticketed on the Reviews page. A finding that names no merged ticket, or one outside the task's sample, is not filed and stays open there for Andy, as does one that fails to file. A replayed result keeps the tickets already filed, and a finding with the same merged ticket and title as one an earlier audit ticketed points at that ticket, so none is filed twice. The same caps hold as for every weekly review: 2 starts a week, 5 per check, 80 turns per task. Reading the sample costs one capped release-note query and at most 3 ticket reads per project a week.
