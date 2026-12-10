# 2026-12-08: One PR description format (AI-666)

Andy (Dec 8): every PR needs one consistent format, managed projects too. AI-665 added the live summary card (ticket, model, cost); AI-666 makes the rest of the description the same everywhere.

- One list, `PR_SECTIONS` (Summary, Risks, How verified), in `packages/domain/src/release-note.ts`.
- The `release-note` check fails a PR missing one or leaving it empty; managed repos get it with the next baseline pin.
- Every automated PR writer fills all three (build, App, epic, baseline CLI, security review), and tests hold each to the check, so automated PRs never go red on boilerplate.
- `## What` and `## Verification` still count (open PRs and older executors); both templates now say `## Summary`.
- No catch-up: managed repos' PR template is a managed file, overwritten by the baseline update.

Feature: [pr-description-format.md](../features/pr-description-format.md).
