# Sync tasks

When `main` moves, open agent PRs lacking it merge `main` (conflicts keep both sides), rerun checks, push (no rebase or force); one per PR at a time, 10 a day (ADR-0747); global cap, not the dial; pause and quota apply. Conflicts or failing checks: Needs you, with files and the latest PR merged into main that the branch lacked (AI-853; one compare read when the task starts); no auto-merge while pending. The flag clears once GitHub reports the PR no longer conflicts (a push, a tick or the merge) (AI-786). Setup: runbook `agent-runs.md` §10

**How it works:** the API starts a sync agent task for each open agent PR that conflicts with `main`, once the batch of merges ends, on the dispatch tick and the hourly open PR pass. It checks the caps and quota first, and flags the ticket Needs-you on conflicts or failing checks.

**How to use:** Automatic once Builds are on

**One update per batch of merges (AI-1578, ADR-0795):** merges less than 5 minutes apart are one batch. Automatic updates start 5 minutes after its last merge, or 20 minutes after its first if merges keep coming, so a burst costs each PR one update. Until then the ticket says the update waits because more PRs may still merge. **Start an update from main** doesn't wait.

**Second route (AI-1365):** before Andy is flagged, failing checks after the merge start one fix task with their output (no fix for dependency or toolchain changes), and a push refused because the branch moved runs the update once more on the new head. Caps still apply; if that fails too, the flag says what each try did.

**Platform stop (AI-1394, ADR-0674):** checks that failed only because the executor's own check run broke (not the project's checks) start no second-route fix and flag nothing; the head's one retry runs as soon as another fix or update in the project pushes, or after 6 hours, instead of after 24.

**Main fixed the failing tests (AI-1529, ADR-0765):** when checks failed after the merge and a later merge to `main` changes a test file they failed in, the head's one retry starts at the next tick, not after 24 hours. An unresolved conflict keeps the 24-hour wait.

**Workflow files from main (AI-1496):** a merge that brings in `.github/workflows/` changes is pushed with the GitHub App's workflows permission. If the App's installation hasn't accepted it, nothing is pushed and the flag says to accept it. Until then that PR's update is tried once a day, and the next try clears the flag.

**Daily cap reset (AI-866, AI-1460):** a PR at the cap waits with no flag; the `sync_cap` flag comes only when it also used the cap up in the 24 hours before, and never while an update still runs. A commit's first platform failure (the platform's fault, not the PR's: ADR-0236) doesn't count toward the 10; a repeat on the same commit does. Once the 24 hours pass, the next dispatch tick or the hourly open PR pass starts the update from main again, and any flag clears with a timeline note.

**Start an update from main (AI-658):** to go sooner, the `sync_cap` box's button (MCP: `build` with `updateFromMain: true`) starts one more update from main on the PR now. Andy's own start is outside the 10-a-day cap (ADR-0191). The `sync_stopped` box has the same button (AI-1529), and `updateFromMain` also works on the flag of a fix task that failing tests stopped, or of its second try on a stronger model (AI-1547); all count toward the 10 a day, and no retry follows on its own. It is refused when an agent task is already running on the ticket, when the ticket has none of these flags, when its PR isn't open, or when a stopped fix task's PR already has main's latest. The flag clears on start.
