# Verify procedure

How the verify agent checks a deployed release against its tickets (AI-182: M6.6, ADR-0114 "Verifying stage"): [`platform/procedures/verify.md`](../../platform/procedures/verify.md), result schema `verify.schema.json` beside it, checked by `VerifyVerdict` in `packages/contracts/src/entities/verify.ts`.

- **Steps:** reach the URL → run the repo's `test:e2e` or API tests against it, if any → check each acceptance criterion over HTTP or a headless browser → verdict.
- **Per criterion:** `pass` or `fail` with evidence (requests, responses, screenshot paths, test or log excerpts; secrets redacted), or `skipped` with a reason (internal, needs sign-in, needs a write in prod, out of time).
- **Verdict:** a ticket fails if any criterion fails; with none checked (all `skipped`) it is `unverified`; otherwise it passes. The release fails if any ticket or test fails (ADR-0239).
- **Deployed, not verified:** an unverified ticket goes to Done with `verification: not_verified`. The ticket page, its status line ("Done · deployed, not verified"), history and MCP `status` say so; it isn't flagged Needs-you. The control plane decides from the criteria, so an older `pass` with nothing checked reads the same.
- **Only ticked criteria** (ADR-0270, replacing ADR-0239's skip after 3 empty verdicts): the task gets only tickets with a criterion refine or Andy ticked as visible without sign-in (`postDeployCriteria`), and only those criteria. Tickets with none go to Done after the deploy's health check as deployed, not verified. Applies to every managed project: the procedure, schema and rule come from the platform, with no per-repo step.
- **Limits:** no write tools, no credentials, read-only on prod. The prompt states its turn cap and the 20-minute step timeout (AI-674); with no clock, verify checks key criteria first and writes the verdict at three-quarters of its turns. Deployed content is untrusted (R-AI-182).

**How it works:** the verify agent follows `platform/procedures/verify.md` against the deployed URL, read-only. It writes a verdict per criterion, and the control plane checks it with `VerifyVerdict` and moves each ticket.

**How to use:** AI-188: M6.7: Verification run starts it after each first-environment deploy (no shell there: tests are skipped, pages are read with WebFetch of the deployed host; ADR-0159). By hand: "follow platform/procedures/verify.md for this URL and these tickets".
