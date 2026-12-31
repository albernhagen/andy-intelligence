---
title: A skipped run of a review check doesn't count beside a run that ran
status: proposed (accepted when Andy merges AI-1436's PR)
date: 2026-12-30
amends: 0585 (skipped review runs are left out before the deferral rule applies)
---

# 0705 — A skipped run of a review check doesn't count beside a run that ran

AI-1436. A label that a review workflow's job ignores still starts the workflow, and GitHub records a `skipped` run on the same head. The merge check counted every review run and accepts only `success`, so the skipped run held a passed PR at "checks failed" with no task working on it (medi PR 628: adding `review-deferred` also recorded a skipped `security-review` run).

## Decision Outcome

| What    | Decision                                                                                                                                   |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Rule    | `assessChecks` leaves a review check's `skipped` runs out when the trusted reporter has another run of that check on the head that wasn't. |
| Kept    | Only skipped runs: not a pass. Failed, neutral, cancelled and unfinished runs count as before. CI checks are unchanged (newest run).       |
| Callers | The gate and MCP `merge_pr` both judge through `assessChecks`.                                                                             |

Rejected: changing the workflows' `if:` (each new label would need the same care, and managed repos run pinned copies); judging only the newest review run (a re-run could then clear a failed review).

### Consequences

- Good: a PR already held this way is judged again by the next hourly open PR pass, with no new push.
- Bad: a review job skipped for a real reason no longer blocks if an earlier run on the same head passed.
