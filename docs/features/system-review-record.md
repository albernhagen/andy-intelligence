# System review record

One place every review of a project's state lands (AI-583, ADR-0218): architecture, security, design and product. The Reviews page (AI-584), alerts (AI-591), trends (AI-592) and the weekly summary (AI-593) read it.

| Term    | Meaning                                                                                                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run     | One review of one type: when it ran, verdict, summary, source link, coverage (security), findings                                                                                                                        |
| Verdict | `fail`: an open critical finding (or a shallow security review); `concerns`: any high or medium; `not_applicable`: nothing to review against yet; `skipped`: nothing merged since the last review (AI-1508); else `pass` |
| Finding | Severity, title, evidence, status `open`, `ticketed` (with its ticket key) or `dismissed` (with the reason)                                                                                                              |

| Source                                 | When it records                                                                                                 | What                                                                                                                                                                                                   |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Milestone review (ADR-0200, retired)   | Until AI-770 (ADR-0271); none since                                                                             | One run per section (architecture, security, product); kept, listed apart on the Reviews page, decided on the run                                                                                      |
| Weekly system security review (AI-491) | When its PR (`Security: system review <date>`) merges into the default branch, in this repo or any managed repo | One security run: coverage per scope and the open risks (status `open`), from the block CI writes at the end of `docs/security/review-coverage.md`; one file read per merge                            |
| Weekly reviews (AI-588, ADR-0221)      | When a weekly review task's result lands, or the week's review doesn't apply or is skipped                      | One run per type per week (`weekly-<type>-<Monday>`): verdict, summary, findings worst first; `not_applicable` with what to add; `skipped` with why; the default branch's commit when its task started |

**How it works:** the API stores each review as a run with its findings in the store, written when a review's result lands or its PR merges. The Reviews page, alerts, trends, the weekly summary and MCP `system_reviews` read from it.

**PRs that merge unread** (AI-1466, ADR-0735) are Andy's choice, not a finding to decide each week: the review writes risk `R-AI-1466` from the project's merge mode, `accepted` where PRs may merge without him and `open` (so listed here) on Manual, where a session holding his GitHub sign-in could still merge directly.

**How to use:** read and decide runs on the [Reviews page](reviews-page.md) (AI-584) or MCP `system_reviews`; earlier milestone-end reviews list apart and are decided the same way. A security finding's decision carries to the same risk id in the repo's next merged review. Managed projects get it with no step: the review workflow runs the platform's script from `main`.
