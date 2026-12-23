# Change records

**Did an improvement help?** (AI-941, ADR-0507, step 1 of epic AI-938.) When the PR behind an improvement merges into its repo's default branch, the platform stores one change record: the project, the source, the signal the change targets, and that signal's numbers over the 14 days before the merge. Fourteen days after the merge, a verdict pass reads the same signal again and stores a verdict. Plain thresholds, no model call. With Autopilot on, a `worse` verdict opens a revert PR and a rule with no effect twice gets a PR that removes it ([Autopilot](autopilot.md), AI-947).

**How it works:** at the merge, one capped read counts the signal over the 14 days before; 14 days later the verdict pass counts it again over the 14 days after and compares the two rates.

**How to use:** nothing to do: records and verdicts happen on their own. Read them under **Measured changes** in a project's Inbox, on a platform fix ticket's page, or over MCP (`list_config_changes` with `id` or `status: "measured"`, `status` on a fix ticket).

## Product

- **Sources.** An accepted config proposal (its App PR on an `agent-rules/` branch, one record per accepted change it carries, at most 10) and a platform fix ticket ("Fix platform: …" or "Find why …", with its `Platform signature:` and `Failed in project:` lines). An Improve PR (`improve_pr`) is reserved for the Improve agent; nothing records one yet.
- **Signals.** A review finding kind: PRs with that kind, of the reviewed PRs with any finding. An agent-task cause (timed out, result rejected, CI red on the first try, review check failed, reworked): the step's ended tasks with it, of all its ended tasks. A platform failure signature: the measured project's ended agent tasks that failed with it, of all its ended agent tasks. A cost-above-norm proposal gets no record: it needs every ticket's size.
- **Verdict.** Each window's rate is count over total. With fewer than 5 PRs or tasks on either side, or a side whose read hit its cap (so PRs or tasks may be missing), the window is extended once by 14 days; still too few, the verdict is **not enough data**. Otherwise **helped** when the after rate is at least 25% lower than before, **worse** when at least 25% higher (or above zero from zero), else **no effect**.
- **Where it shows.** A project's Inbox lists its latest 20 records under **Measured changes**, below the config proposals. A platform fix ticket's page shows its record under the Needs-you box once its PR merged. MCP: `list_config_changes` with `id` returns `changeRecord`; with `status: "measured"` and `project`, the project's records; `status` on a platform fix ticket returns `changeRecord`. Only records whose measured project the caller can read are shown.

## Architecture

- Contracts: `ChangeRecord`, `ChangeSignal`, `SignalWindow` (`entities/change-records.ts`); `ChangeRecordStore` with an in-memory fake and a shared contract suite. Firestore: `projects/{sourceProjectId}/changeRecords/{id}`, id `config-<changeId>` or `fix-<ticketId>`, so a redelivered merge writes nothing. Server-only. Default single-field indexes only (`dueAt`, `mergedAt`); a decided record's `dueAt` is null.
- `ConfigChangeStore.listAcceptedForPullRequest` finds an accepted proposal by its PR link.
- Domain: `changeVerdict` (the rule, `change-verdict.ts`) and `ChangeRecords` (`change-records.ts`). The GitHub webhook calls `merged` on each merged PR and then `maybePass`. AI-947: `ChangeFollowUps` (`change-follow-ups.ts`) runs after each pass; it stores a rule's second window (`second`, `secondVerdict`) and the PR it opened (`followUp`) on the record.
- Caps (ADR-0191): a merge reads one capped window per record (at most 300 ended tasks, or the latest 100 reviewed PRs and 500 findings). The verdict pass runs on merges, at most once an hour per instance, and decides at most 5 records, one capped read each, plus one due-list query per project.
- API: `GET /api/projects/{projectId}/change-records` and `…/change-records/{recordId}`.
