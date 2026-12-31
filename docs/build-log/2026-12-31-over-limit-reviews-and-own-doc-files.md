# 2026-12-31: Over-limit reviews count, and docs in their own files (AI-1447, AI-1461)

- One PR for both, at Andy's request (finish Up next overnight, combining PRs that would block each other). Builds can't edit `platform/actions/` or `template/.github/` yet, so a session wrote it.
- AI-1447: a review that finished past `--max-turns` is gated, posted and recorded as a normal one, in both review workflows and in `review-dispatch.yml`. `scripts/review-answer.mjs` copies the executor's over-limit rule (`finishedOverTurnCap`, AI-1197) instead of importing it, because the secrets check guards `scripts/review-*` but not `executor-report.mjs`; a test keeps the two alike.
- Not seen: an over-limit review's own execution file. The executor reads the same field from the same action version. If it were missing, the check would still fail as "not reviewed".
- AI-1461: the managed agent rules send each feature, risk and entry point to its own file. Existing projects get a ticket through catch-up `agent-rules-own-doc-files`.
- `BASELINE_CLI` goes to v1.16.0 (the catch-up list ships in it).
- AI-1485 rides along, since Andy merges this PR anyway: a PR that changes an `infra/` folder at any depth needs his plan approval. Merge it before AI-1453 (PR 1326), which lets builds edit nested `infra/` folders. Still open: Terraform in folders not named `infra/`.
- PR 1341 (AI-1482) and PR 1342 (AI-1484) are merged into this one, so Andy merges once. Both reviews' findings on 1342 are fixed here because its fix task may not edit `gate*` files: a refused merge no longer claims a fix task on the strength of an older flag, and the merge card and the stall ladder read the refusal.
- PR 1352 (AI-1469) and PR 1346 (AI-1483) are merged in as well: 1346 pinned the same CLI tag as PR 1341, and both conflicted with this PR.
