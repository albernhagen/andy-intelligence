# 2026-12-22: Two task eval cases that never passed (AI-1125)

**What:** both are the only case for their step, so removing either would leave refine or fix uncovered. Both are kept and changed.

- `refine-ai-773-new-workspace-deps`: the judge asked for details the ticket never states (the named glob, exact record, file names). Criteria cut to two the ticket body supports (create the missing dir and install; tests and docs).
- `fix-ai-692-glossary-lint`: the log kept the full lint script header, so the task likely ran the whole chain (gen:api, knip, prettier) and hit a sandbox limit. The log now holds only the eslint output. The shallow checkout here can't read the case commits, so this is unverified: check the next run; if it still reports a blocker, read its reason.
