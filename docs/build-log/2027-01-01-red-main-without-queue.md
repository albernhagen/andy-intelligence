# 2027-01-01: A red main is fixed with no PR queued, and fix tasks wait for it (AI-1566)

- In medi, main failed `check` at 03:47 UTC and no fix ticket was filed, because main's re-run and fix ran only while a PR was in the merge queue. Three fix tasks started on PRs 832, 833 and 834 instead. Found in the code; medi's queue record and logs weren't read.
- Main's own check events and the hourly open PR pass now run the round. A PR that fails only what main fails, for the same reason, waits (`prFix.waiting = main_red`) and takes main in once it is green. Decision in [ADR-0793](../architecture/adr/0793-red-main-is-fixed-first.md).
- `MergeQueue.rounds` is public so the webhook and the pass can use the queue's own round. The PR comparison is in `packages/domain/src/main-red-hold.ts`.
