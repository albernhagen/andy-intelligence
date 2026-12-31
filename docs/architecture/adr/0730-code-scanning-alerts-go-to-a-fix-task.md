---
title: Code scanning alerts that block a merge go to a fix task, and dismissing them frees the same head
status: proposed
date: 2026-12-31
amends: 0178 (a code scanning tool whose alerts block the merge is a failed check too)
---

# 0730 — Code scanning alerts that block a merge go to a fix task, and dismissing them frees the same head

AI-1484.

## Cause

GitHub passes a code scanning tool's check run (such as `CodeQL`) unless an alert is high, critical or an error. A branch's code scanning rule can block on less: MEDI blocks on medium. Its PR 700 had a passed `CodeQL` run titled "2 new alerts including 2 medium severity security vulnerabilities". The merge check read a pass, GitHub refused the merge, and the one attempt that commit gets was spent. The PR waited for Andy and kept its file lease.

## Decision

- **Read the alerts, not the conclusion.** A tool's run counts as a failed required check when the alerts in its title reach the rule's thresholds. The merge check, the fix tasks, the merge card and the hourly sweep of PRs no ticket owns share this one reading.
- **A refusal is the backstop.** When the title says too little (it may name only some severities), the merge is tried. If GitHub refuses over alerts, the PR's build run stores the commit, the tool and what its run said (`prFix.scanRefusal`). The commit then counts as failed and a fix task starts within the existing caps. Andy is flagged `merge_failed` only when no fix task can take it.
- **Same commit, tried again.** The refusal holds while the tool's run says the same. Once it says something else (alerts dismissed, a new scan), the commit is judged afresh and may merge.
- **Never dismissed here.** The control plane only reads check runs and their annotations. No new GitHub permission.

## Rejected

- Reading GitHub's code scanning alerts API: exact, but it needs a permission not every installation has granted.
- Trying the merge again every hour after a refusal: a call and a ticket comment each time, with nothing changed.

## Consequences

- Good: a PR with alerts gets a fix within minutes and stops holding other tickets back.
- Bad: it depends on the wording of GitHub's run titles and refusal message. If the title changes, the refusal still catches it; if both change, the ticket is flagged as before.
- Bad: dismissed alerts are noticed only when GitHub updates the tool's run.
- Managed projects get it with no change: the control plane does this for every project.
