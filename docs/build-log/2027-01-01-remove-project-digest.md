# 2027-01-01: The project digest is gone (AI-1535)

- MCP `digest` and `retry_digest_summary`, their API routes, the digest's code and the `summarize` agent step are removed (ADR-0781). The web had not shown the digest since AI-775.
- "Digest" now means one thing: the daily Needs-you email. Files named `notify-digest`, `autopilot-digest` and `services/digest.ts` are that email's, and stay.
- The digest's tests were the only ones that ran the dispatcher next to its dry run (what In flight's queue shows). They moved to `next-up-dispatch.test.ts`.
- `summarize` was the only step that ran with no tools at all, so the executor's `no_tools` switch went with it. Every step not listed by name is read-only.
