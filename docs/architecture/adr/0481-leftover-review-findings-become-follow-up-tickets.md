---
title: Leftover adversarial should-fix findings become follow-up tickets
status: proposed (accepted when Andy merges AI-982's PR), amended by 0759 and 0762 (reviews started from main)
date: 2026-12-22
amends: 0134 (should-fix fails the adversarial check), 0293 (a spent review fix cap flags Andy)
---

# 0481 — Leftover adversarial should-fix findings become follow-up tickets

AI-982: A should-fix left after two fix tasks becomes a follow-up ticket.

## Context and Problem Statement

Since ADR-0134 an open `should-fix` fails the `adversarial-review` check like a blocker, so a clean check means a clean PR for the merge verdict. Since ADR-0293 a PR gets at most 2 review fix tasks; after that the ticket is flagged `fix_cap` and the PR waits for Andy. From Dec 10 to 20, 9 of 26 merged agent PRs needed a hand commit before they could merge, most for a should-fix. Only Andy's `review-accepted` label passes the check with open findings, and it passes blockers too.

## Decision Outcome

When an agent PR's review fix tasks are spent (both used, or the second only answered and the review still failed) and the adversarial review is the only failed check, the fix loop (`packages/domain/src/review-deferral-filer.ts`) defers the leftover findings instead of flagging Andy, when all of these hold (`deferrableFindings` in `review-deferrals.ts`):

- the adversarial verdict on this head failed with no `blocker`, at least one `should-fix`, and at most 3 findings (`MAX_DEFERRED_FINDINGS`, ADR-0191: automatic writes are capped);
- the security review's comment has no finding above `low`;
- the PR's ticket isn't itself a deferred finding (one level, so a PR can't chain paid builds).

Deferring files one ticket per finding in Up next under the PR ticket's epic (body opens with `**Deferred review finding**`, links the PR and ticket, the finding text marked as the agent's), posts a PR comment naming the head (`<!-- deferred-sha: … -->`) and the tickets, then adds the new `review-deferred` label (`CodeHost.markReviewDeferred`, which can add no other label). The claim is written on the build run's `prFix.deferral` first and read back, so a second instance backs off.

The label's `labeled` event runs `adversarial-review.yml` without the agent, whoever added it (a job skipped by its `if` would count as a passing check): `agent-review-prepare` gives mode `deferred` only when the actor is the control App (anyone else: `unavailable`, the check fails), and `scripts/review-gate.mjs` passes only if the sticky verdict is for this head, has no blocker, 1 to 3 should-fix or question findings with at least one should-fix, and the App's comment for this head names a ticket per finding. The sticky comment's heading becomes `⚠️ … moved to follow-up tickets`. The label is removed on the next push, like `review-accepted`. The gate's merge verdict stops counting the adversarial should-fix findings recorded for that head only while `prFix.deferral` names it with tickets; blockers and security findings still count.

One deferral per PR: a later head that runs out again goes to Andy. Anything else goes to Andy as before (`fix_cap`), with a sentence saying why nothing moved. A labelled run that still fails, or doesn't run within 30 minutes, also flags Andy.

### Consequences

- Good: PRs stuck only on minor findings reach the gate on their own; each let-through finding is a tracked ticket. One in, one out: replaces the `fix_cap` Needs-you row for should-fix-only PRs.
- Bad: the control App can now pass the adversarial check, a power only Andy held. It is bounded to should-fix and question findings, re-checked in the workflow from the base branch's script, and the App's GitHub permissions are unchanged (it already had Issues write for labels).
- Accepted: Up next tickets refine and build under the usual switches and caps, so a deferral can start paid work (at most 3 tickets per PR, one level). A push after the deferral re-runs the review, which may raise the same findings again. MCP `merge_pr` and the web Merge button still count the deferred findings (they read no build run); the gate is the automatic path this serves. Two instances racing past the read-back could each file (at most 6 tickets).
