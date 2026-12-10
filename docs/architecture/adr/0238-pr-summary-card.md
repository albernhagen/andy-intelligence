---
title: The control plane writes one summary card into every PR linked to a ticket
status: proposed
date: 2026-12-08
---

# 0238 — The control plane writes a summary card into every linked PR

AI-665 (epic AI-664: Give every PR a rich summary). Andy, 2026-12-08: "I like PRs to have a consistent format that always gives me information like cost, model, deep link ticket, etc. Make this best in class", "and ensure it applies to managed projects of course".

## Context and Problem Statement

Build PRs (`executor-publish.mjs`), App PRs (brief, architecture, ideate, baseline, AGENTS.md proposals) and session PRs each write their own description. None shows cost, the epic or the milestone; only build PRs name a model. The facts live in the control plane, and cost keeps changing after a PR opens (fix runs, merges).

## Decision Outcome

| Topic         | Decision                                                                                                                                                                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One renderer  | `renderPrCard` (`packages/domain/src/pr-summary-card.ts`): ticket (deep link, type, size, stage), epic, milestone, latest model and tier, cost (`ticketCost`: paid, subscription at API rates, tokens, unknown, running), risk and confidence; a collapsed list of agent tasks and acceptance criteria.          |
| Who writes    | The control plane, on signed `pull_request` webhooks (opened, reopened, ready_for_review, closed when merged; synchronize and edited only restore a missing card, with no store read while it is there), first delivery only, for a PR linked to a ticket (`ticketKeyFor`) in any registered repo, never a fork. |
| Where         | Between `<!-- andy-intelligence:pr-summary … -->` markers, replaced in place; a new card goes right after the description's first meaningful paragraph, so ticket linking and the `release-note` check read what they did before.                                                                                |
| Writes        | `CodeHost.editPullRequestBody`: one read, a write only when the text changes (our own `edited` echo finds the card and reads nothing more). Descriptions at 60,000 characters or more are left alone.                                                                                                            |
| Managed repos | Nothing to carry: the App already writes PRs there and every registered repo's webhooks reach the control plane. `Catch-up: none`.                                                                                                                                                                               |
| Not here      | One section list for every PR kind and a check that enforces it: AI-666.                                                                                                                                                                                                                                         |

### Consequences

- Good: every linked PR, here and in managed repos, shows the same facts, kept current; no agent or session has to remember them.
- Bad: one extra GitHub read per PR event and a write when the card changes; each write re-runs the `release-note` check. A person editing the description in the same second as a card write can lose that edit (read-modify-write); the next event restores the card, not their text. R-AI-665.
