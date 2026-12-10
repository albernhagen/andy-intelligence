# 2026-12-10: Session PRs that conflict with main get an update from main (AI-715)

**Cause:** Andy kept finding thread PRs (PRs 672, 686) conflicted with main days after the fact. Update-from-main tasks (ADR-0083, ADR-0222) only covered PRs a build agent task opened: `SyncRuns` read build runs, and the executor and `executor-publish.mjs` accepted only `agent/<KEY>/<run>`. A session PR got only the merge queue's GitHub update-branch, which gives up on a real conflict, and only once it was already queued. The docs/architecture/glossary.md banned-word line (a copy of `TERMS` in `eslint.config.js`) conflicted three times on Dec 9 as AI-689..693 each extended it.

**Change (ADR-0246):**

- When main moves, a ticket's open non-draft session PR (`claude/<name>` or `<KEY>/<name>`) that GitHub reports as conflicting gets the same update-from-main task, with the same caps. Its state is read from its own sync runs (`buildRunId` null).
- A stopped update (agent or session) flags `sync_stopped`, whose action opens the PR.
- The glossary no longer repeats the banned-word list; `TERMS` in `eslint.config.js` is the one copy.

**Not covered:** a PR with no linked ticket still only gets GitHub's update-branch in the merge queue.
