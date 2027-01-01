# PR summary card

Every PR linked to a ticket, in this repo and every managed repo, gets one summary card in its description, written by the control plane (AI-665, ADR-0238). Build, App and session PRs all show the same facts.

**How it works:** the API's GitHub webhook handler receives each PR event, reads the linked ticket and its agent tasks from the store, renders the card and writes it into the PR description as the GitHub App. Details on when it writes are below.

**How to use:** nothing to do: open any PR whose branch or first description line names its ticket (`KEY-n` or the ticket link). The card appears within seconds and updates on every push, edit and merge.

| Row              | Shows                                                                                                                                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Header           | The ticket as `KEY: title`, deep-linked to the web UI; type, size, stage                                                                                                                                                                 |
| Epic, Milestone  | Deep links, or "None"                                                                                                                                                                                                                    |
| Model            | The latest agent task's model and tier (or "pinned model"), and its step                                                                                                                                                                 |
| Cost             | The ticket's agent-task total: paid and subscription (API rates), tokens, unknown, running. "Not tracked" when a session or a person built the code (AI-745)                                                                             |
| Code             | Net non-test source lines, added, removed and files (AI-825); informs, never fails                                                                                                                                                       |
| Eval             | Only on a platform PR with a task eval run (AI-886): its verdict against the newest main run, pass rate, cost per passed case, that run's figures and a link to Settings → Default models. "Running" while it goes; no row without a run |
| Attention        | The ticket's Attention (AI-1048), then size, risk, product impact, architecture impact and confidence, each with its reason as escaped plain text; a missing part is left out, and no row without an Attention                           |
| Details (folded) | The newest 10 agent tasks (step, model, tier, status, cost) and up to 12 acceptance criteria                                                                                                                                             |

**When it updates:** when the PR opens, reopens, turns ready or merges, so stage and cost are current at review and final at merge. A push or edit only puts back a card that is missing (one GitHub read, no store read: AI-710's read budget). A card already there is replaced in place; edits inside its markers are overwritten. A new card goes right after the description's first paragraph (the ticket link), so linking and the `release-note` check don't change.

**Code row:** one paginated read of the PR's file list (up to 300 files) per card write; tests and `docs/` don't count (`isNonTestSource`). A failed read leaves the row out.

**Eval row:** one read of the recent task eval runs per card write, for PRs of the platform repo only (`PrCardDeps.evals`); the newest run whose PR number matches. A run that finishes after the card was written shows on the next write (open, reopen, ready, merge); no event is added for it. A failed read leaves the row out. See [task evals](task-evals.md).

**Public:** on a public repo (every managed repo is, runbook `managed-project.md`) anyone can read the card. Text shaped like a known key or token (in a title, criterion or reason) shows as `[redacted]` (AI-1555); the ticket keeps it.

**Not shown:** PRs from forks, PRs with no ticket key in the branch or first line, descriptions of 60,000 characters or more.

**Code:** `renderPrCard`, `withPrCard`, `PrSummaryCards` (`packages/domain/src/pr-summary-card.ts`); wired in `apps/api/src/github/webhook-wiring.ts`, run by `webhook-delivery.ts`. Next: one section list for every PR kind (AI-666).
