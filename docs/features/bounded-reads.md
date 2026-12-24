# Bounded reads

Lint fails a new Firestore read with no cap (AI-824, ADR-0191: caps on reads). The shared ESLint preset's rule `reads/bounded` checks the files a repo lists in `boundedReads`: a `.get()` on a collection or query fails unless its chain has `.limit(n)` or `.limitToLast(n)`, or a comment says why it is bounded. Document reads, aggregates, a `.get()` with arguments and test files pass. In typed TypeScript the receiver's type decides (`Query`, `CollectionReference`, `CollectionGroup`); without types, any `.get()` not on `.doc()`, `.count()` or `.aggregate()` counts.

**How it works:** `pnpm lint` and the PR's `check` job run the rule; a flagged read fails until it has a limit or a reason.

**How to use:** add a limit in the chain. A limit set on an earlier statement (`query = query.limit(5)`) is not seen. When the read can't grow, say why on the line above its statement or inside it:

```ts
// bounded-by: one document per weekday, so at most 7
const snap = await this.days(projectId).get();
```

**This repo:** on for `packages/store/src/**/*.ts`, with no `reads/bounded` suppressions left. The 12 reads that predated the rule (ticket, question, event and run lists, and one config-change history) now carry a cap (AI-1079). Each cap is a named constant next to its port in `packages/contracts` (`TICKET_LIST_READ_MAX` 5,000, `TICKET_EVENT_READ_MAX` 2,000, `QUESTION_LIST_READ_MAX` 2,000, `RUN_LIST_READ_MAX` 1,000, `CONFIG_CHANGE_DECISION_READ_MAX` 500), and the in-memory fakes cut at the same caps. A read that returns exactly its cap returns the cut list and logs a `WARNING` ("a list read reached its read cap; the list may be incomplete") with the read's name, so a project that outgrows a cap shows up in the logs before it shows up as missing tickets. The ticket event reads (`listEvents`, `listStageChanges`) read newest first by document id and keep the newest events at the cap; `getLatestPullRequest` reads only the newest `pr_linked` event. Each query orders only by what its single-field index already gives (document id, next to at most one equality filter), so no composite index is needed.

**Managed projects:** off until a repo lists files, so the baseline update never fails. The starter turns it on for `src/store/**/*.ts`. An existing repo adds `boundedReads: { files: ["<store glob>"] }` to `strictPreset({ ... })` in `eslint.config.js`, runs `pnpm exec eslint . --suppress-rule reads/bounded` and commits `eslint-suppressions.json`; that PR needs Andy's `ratchet-accepted` label ([lint-ratchet.md](lint-ratchet.md)).
