# PR description format

Every PR into a default branch, here and in every managed repo, has one description shape (AI-666): the ticket link first, the release-note block (`What changed:`, `How it works:`, optional `Needs you:`; ADR-0121), then three required sections, each with text:

| Section           | What goes in it                               | Older heading that still counts |
| ----------------- | --------------------------------------------- | ------------------------------- |
| `## Summary`      | What the PR changes, in plain words           | `## What`                       |
| `## Risks`        | What could break and how badly, or "None"     | none                            |
| `## How verified` | The tests, checks or steps that show it works | `## Verification`               |

The title starts with the ticket key: `KEY-123: What it does` (AI-1309). The same check fails a PR whose title doesn't, and re-runs when the title is edited. That includes PRs the App opens: each gets its own ticket, "App PR: …", in the repo's project, whose key starts the title, and which closes when the PR merges or closes (AI-1310). An App PR opened another way (the weekly security review) gets its ticket and key from the hourly owner sweep. Dependabot's PRs skip the check.

The release-note lines stop at the next field line (`Catch-up:`), and the `release-note` check fails a line holding a code name (camelCase or snake_case, like `epicRunsAtOnce`), naming the word to replace (AI-1006). A build PR never fails it on its first run: the publish step splits each code name in the agent's note into plain words (`merge_hold` becomes "merge hold") before it opens the PR (AI-1108).

Other sections (Why, Plan, Security, Docs …) may follow. HTML comments (template hints) don't count as text. The list is defined once, `PR_SECTIONS` in `packages/domain/src/release-note.ts`.

Who writes them:

| PR kind                                                                                     | Where                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build PRs                                                                                   | `scripts/executor-publish-body.mjs`: Summary (agent's, cut to 8,000 characters, its headings turned into bold lines so the section is never empty), Risks (riskiest step, failed checks, tooling files), How verified (each check) |
| App PRs (brief, spec, architecture, AGENTS.md rules, baseline update, epic and morning PRs) | `appPrBody` in `packages/domain/src/app-pr-note.ts`; `ensurePrFormat` adds any missing part before the App opens a PR                                                                                                              |
| Registration and baseline-CLI PRs                                                           | `platform/baseline/plan.mjs` (`baselinePrSections`)                                                                                                                                                                                |
| Weekly security review PR                                                                   | `.github/workflows/system-security-review-run.yml`                                                                                                                                                                                 |
| Session and human PRs                                                                       | The PR template (`.github/pull_request_template.md`, managed: `template/.github/…`)                                                                                                                                                |

The live summary card (ticket, model, cost: AI-665) is written into the description by the control plane and is separate from these sections.

**How it works:** the `release-note` check, a GitHub Actions step (`platform/actions/release-note-check`), runs on each PR and on each description edit. It parses the description with the shared rules in `packages/domain/src/release-note.ts` and fails, naming the missing or empty part.

**How to use:** fill the template's sections when you open a PR; if the check fails, edit the description to re-run it. Locally: `pnpm ready --body <file>`. Dependabot PRs are skipped.
