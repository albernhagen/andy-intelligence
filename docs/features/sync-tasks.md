# Sync tasks

When `main` moves, open agent PRs lacking it merge `main` (conflicts keep both sides), rerun checks, push (no rebase or force); one per PR at a time, 3 a day; global cap, not the dial; pause and quota apply. Conflicts or failing checks: Needs you, with files and the latest PR merged into main that the branch lacked (AI-853; one compare read when the task starts); no auto-merge while pending. The flag clears once GitHub reports the PR no longer conflicts (a push, a tick or the merge) (AI-786). Setup: runbook `agent-runs.md` §10

**How it works:** the API starts a sync agent task for each open agent PR behind `main`, on the dispatch tick and the hourly open PR pass. It checks the caps and quota first, and flags the ticket Needs-you on conflicts or failing checks.

**How to use:** Automatic once Builds are on

**Daily cap reset (AI-866):** a `sync_cap` item needs no press. Once the 24 hours pass, the next dispatch tick or the hourly open PR pass starts the update from main again, and the flag clears with a timeline note.
