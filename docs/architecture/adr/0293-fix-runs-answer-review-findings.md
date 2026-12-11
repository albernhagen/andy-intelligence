---
title: "Fix runs also take review findings: fix each with a test, or answer it with evidence"
status: proposed (accepted when Andy merges AI-831's PR)
date: 2026-12-11
amends: 0026 (the implementer that answers findings can be a fix task), 0178 (review checks start fix runs too; a third outcome)
---

# 0293 — Fix runs also take review findings: fix each with a test, or answer it with evidence

AI-831. On 2026-12-11 four auto-built PRs (786, 787, 788, 790) stalled on adversarial-review `should-fix` findings. ADR-0178 kept the review checks out of fix runs ("answered, not fixed blind", ADR-0026), and nothing else answered them, so every agent PR with a finding waited for Andy or a hand session. That defeats auto-build.

A second cause: the review's `discussion.md` keeps only the PR text and comments of the repo's owner, members and collaborators. Agent PRs are opened by the App, whose association is `CONTRIBUTOR`, so the reviewer never saw the build's own summary, including its One in, one out line, and asked for a line that was already there (PR 786).

## Decision

| Topic          | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discussion     | `agent-review-prepare` also keeps the PR text and comments written by the `agent-bot` login (the App that opens agent PRs). Still untrusted data for the reviewer.                                                                                                                                                                                                                                                                             |
| Trigger        | ADR-0178's fix run, now also when a review check (`adversarial-review`, `security-review`) failed on the head with findings (not "not reviewed"). It waits until the required CI checks and the review checks have all finished, so one run sees every failure and every finding.                                                                                                                                                              |
| Input          | The failing review's latest comment on the PR (`CodeHost.reviewComment`: the newest `github-actions[bot]` comment that starts with the role's marker, at most 20,000 characters), only when it reviewed this head. Untrusted data in the prompt, beside the CI logs.                                                                                                                                                                           |
| What it may do | Fix a finding with a test. Answer an adversarial `should-fix` or `question` that it can show is not a real problem, with evidence (file and line, or a test that already covers it). A `blocker` or a security finding is only fixed, never answered: if it can't be fixed, the outcome is `not_fixed` and Andy decides on the override label (ADR-0026 unchanged). It never adds `review-accepted` or `security-accepted`; it holds no token. |
| Answers        | The result gains `replies[]` (at most 10: finding title, `fixed` or `not_a_problem`, evidence) and a third outcome, `answered` (no code change, every open finding answered). The publish job posts one comment with the answers as the App, **before** it pushes, so the review on the new head reads them. `fixed` replies name the commit.                                                                                                  |
| Answered only  | Nothing is pushed. On the next dispatch tick the fixer re-runs the failed review checks on that head once (`rerunCheck`); the reviewer reads the answers and keeps or drops each finding.                                                                                                                                                                                                                                                      |
| Caps           | ADR-0178's: one fix run per PR head; at most 2 fix runs per PR for CI failures and 2 more for review findings (`MAX_REVIEW_FIX_RUNS_PER_PR`); one run per ticket; global cap, pause, quota. Past the cap, or when the review still fails after the answered head's re-run, the ticket goes to Needs-you with the open findings' titles, once per head.                                                                                         |
| Build PRs      | `build.md`'s `summary` carries a `One in, one out:` line when the change adds what that rule lists; the executor already puts the summary in the PR body.                                                                                                                                                                                                                                                                                      |

Managed projects get it with no step: the control plane, the executor and the pinned review workflows are the platform's.

## Consequences

- Good: an agent PR with review findings gets up to two tries at clearing them before Andy hears of it; the reviewer sees the build's own explanation.
- Good: blockers and security findings still clear only by a fix or Andy's label.
- Bad: each review-fix run is a run of quota; an answered head costs one more review run.
- Accepted: the answers are agent text the reviewer reads; the review procedure already treats replies as context that can settle only a `should-fix` or `question`, and checks the code, not the claim (risk R-AI-831).
