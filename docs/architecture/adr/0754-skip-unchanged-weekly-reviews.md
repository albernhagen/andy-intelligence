---
title: A weekly review is skipped while nothing merged since its last one, at most four weeks in a row
status: proposed, amended by 0772 (the summary is gone)
date: 2026-12-31
amends: 0221 (when a type is due, a new verdict), 0230 (no summary when every review was skipped)
---

# 0754 — A weekly review is skipped while nothing merged since its last one, at most four weeks in a row

AI-1508. Every project gets four weekly reviews and a summary on the top model tier (ADR-0221, ADR-0230), whether or not it changed. With 10 projects and a couple active, most of them would read the same code again.

## Decision Outcome

- **The check.** Before a type starts, the control plane compares the default branch's head with the commit recorded on the type's last review. Same commit: no task starts.
- **The commit** is the head read just before the review's task starts. It travels in the task's prompt and is stored on the run as `reviewedCommit` when the result lands. If something merges before the task checks the code out, the stored commit is the older one, so the next week runs again: the error costs one extra review, never a missed one.
- **The record.** The week stores a run with the new verdict `skipped` and the reason as its summary. It is not `not_applicable`, which means the type has nothing to review against. A skipped run reviewed nothing: the last review stays the type's latest, with its open findings, and the skip shows beside it. It counts as recorded for staleness.
- **Four weeks.** After four skipped weeks since the last review the type is due every week until a review lands, so a failed or not-applicable fifth week doesn't start the count again.
- **Unknown runs.** A head that can't be read, or a last review with no commit, skips nothing.
- **Several repos.** A project with more than one repo is never skipped: one repo's head can't say that nothing merged in the others, and the audit and product review read merges from all of them.
- **Run now** ignores the check: a press is Andy's own spend, and its result replaces the skipped week.
- **The summary** needs at least one review that ran that week.

### Rejected

- Comparing merge dates from the release notes: a direct push or a missing note would look like no change.
- Storing nothing for a skipped week: the type would look stale, and nothing would count the four weeks.

### Consequences

- Good: a quiet project costs one review per type every fifth week and at most two GitHub reads per check.
- Bad: a quiet project with several repos still gets every review each week.
- Bad: a change outside the repo (a finished milestone, stuck tickets) waits up to four weeks for the product review. Run now covers it sooner.
- Bad: code from before AI-1508 can't read a `skipped` run, so rolling the API back past it breaks the Reviews page of projects that have one.
- Managed projects get it with no step: the control plane runs the check for every project.
