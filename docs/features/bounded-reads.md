# Bounded reads

Lint fails a new Firestore read with no cap (AI-824, ADR-0191: caps on reads). The shared ESLint preset's rule `reads/bounded` checks the files a repo lists in `boundedReads`: a `.get()` on a collection or query fails unless its chain has `.limit(n)` or `.limitToLast(n)`, or a comment says why it is bounded. Document reads (`.doc(id).get()`), `count()` and other aggregates, a `.get()` with arguments, and test files always pass. In typed TypeScript the receiver's type decides (`Query`, `CollectionReference`, `CollectionGroup`); without types, any `.get()` not on `.doc()`, `.count()` or `.aggregate()` counts.

**How it works:** ESLint runs the rule in `pnpm lint` and in the PR's `check` job; a read it flags fails the check until it has a limit or a reason.

**How to use:** add a limit in the chain. A limit set on an earlier statement (`query = query.limit(5)`) is not seen. When the read can't grow, say why on the line above its statement or inside it:

```ts
// bounded-by: one document per weekday, so at most 7
const snap = await this.days(projectId).get();
```

**This repo:** on for `packages/store/src/**/*.ts`. Reads capped by a helper's limit carry a `bounded-by:` comment; the 12 truly unbounded reads that predate the rule are in `eslint-suppressions.json`, so they pass while their file's count holds. After capping one, `pnpm exec eslint <file> --prune-suppressions` drops it.

**Managed projects:** off until a repo lists files, so the baseline update never fails. The starter turns it on for `src/store/**/*.ts`. An existing repo adds `boundedReads: { files: ["<store glob>"] }` to `strictPreset({ ... })` in `eslint.config.js`, runs `pnpm exec eslint . --suppress-rule reads/bounded` and commits `eslint-suppressions.json`; that PR needs Andy's `ratchet-accepted` label ([lint-ratchet.md](lint-ratchet.md)).
