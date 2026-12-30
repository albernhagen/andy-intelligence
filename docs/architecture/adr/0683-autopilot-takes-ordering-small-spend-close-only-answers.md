---
title: Autopilot takes ticket-order answers in any wording, small spends, and hand-off decisions that only close
status: proposed (AI-1410; accepted when its PR merges)
date: 2026-12-30
amends: 0663 (Autopilot takes recommended answers whatever the ticket's score), 0570 (a build's leftover decision is asked as a question)
---

# 0683 — Autopilot takes ticket-order answers, small spends and close-only decisions

AI-1410. On Dec 30 the daily email listed 37 items; MEDI had 21, and 13 of those were held questions with a recommendation Andy would have pressed. Three causes:

- Ticket order in other words (`sensitive_answer`): "wait for it to merge", "must they merge first", "once PR #545 has merged", "to merge and reuse". AI-1379 only skipped a merge word after a ticket key.
- Small spends rated `spend` (`costly_answer`): 300 calls a day inside a free tier, about $0.10 a month, 10 of an existing 40 daily requests, a guard test instead of new calls.
- Build hand-off decisions (ADR-0570) have no cost rating, so even a recommendation that only closes the ticket waited.

## Decision Outcome

| What        | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordering    | A merge word is also skipped when what merges is a PR number, a pronoun (it, they) or "that PR" / "the … tickets", right after "wait for/until", "once/after/before" or "must/should it, they or a key or PR number merge first", with only a bracketed description between, and the phrase may end at "and". No other free text may sit between, so "wait for it, then be allowed to merge" still holds. Merge mode, rules, auto-merge, who merges, by hand, without review still hold anywhere.                                                                                                                                                                                                                                                        |
| Small spend | A `spend` answer is taken when every dollar figure in the question and answer is $1 or less (any money it can't size exactly, such as "$1k", "$1 million", "500 dollars" or a euro or pound sign, holds it), nothing names a paid plan, upgrade, subscription or new account, and it shows the spend is small: a dollar figure, a free tier or allowance, or an answer that caps it with a number and a rate ("300 a day", "Cap at 10 a run"); a bare "only" or "cap" is not enough, a cap must be 1,000 or less, and a unit price, pay as you go, "beyond the free tier" or "no limit" always holds it. The keyword guard still reads it, with only the words spend, cost, price and budget skipped; `paid`, `billing`, security and access still hold. |
| Close-only  | An unrated question whose recommended choice has `effect: close` is judged as `reversible`. One whose recommendation builds still waits (`no_cost_rating`): an agent-made ticket still never starts a paid run without Andy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Unchanged   | `trust`, `facts`, tasks for Andy, the caps, once per flag, Undo.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

The rule is recomputed on every pass, so rows already waiting clear on the first pass after deploy.

### Consequences

- Good: about 10 of MEDI's 21 rows clear with no action from Andy; the same rules apply to every project.
- Bad: a cap or a sub-dollar spend goes ahead without a look, and a decision that closes a ticket closes it. Bounded by every run and spend cap, the project's own spend cap, the merge gate, and Undo (a closed ticket's answer reopens).
- Risk: [R-AI-1015](../../security/risks/R-AI-1015.md).
