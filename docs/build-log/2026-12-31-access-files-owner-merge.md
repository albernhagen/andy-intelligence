# 2026-12-31: Andy merges changes to sign-in, token and sandbox code (AI-1506)

- From the December 31 system review; Andy approved the four paths it named, expecting "a few more merges a month".
- Measured before building: 77 PRs in 30 days touched those paths and merged without him. Naming only the files that grant access brings that to 33, even with the MCP token, `firebase.ts` and sandbox profile files the ticket missed (ADR-0748). Asked him which he wants; built the shorter list, which he can widen with one line.
- Each kind of file has its own text on the merge card: what it controls, what to check.
- `scripts/executor-preview-check.mjs` used to be listed as a review step, because "preview" contains "review". It is now listed with the build sandbox.
