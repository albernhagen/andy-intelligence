# 2026-12-31: Builds may edit shared actions and .github files (AI-1471)

- Andy: anything a session can build, the platform should build too. He chose "Shared actions and .github files" on Dec 31; the sandbox rules and `CODEOWNERS` stay blocked. Decision in ADR-0731.
- Fix tasks may repair an owner-merge file only when the PR already changes it. The publish job checks that from git.
- AI-1453 (builds may edit `infra/`) merged first; both rules hold. A fix never edits `infra/`, even on a PR that changes it: only a build may (ADR-0718).
