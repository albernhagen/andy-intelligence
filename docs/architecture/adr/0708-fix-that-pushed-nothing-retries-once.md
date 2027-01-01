---
title: A fix task that pushed nothing records why and runs once more on the same head
status: proposed, amended by 0764 (a first fix on the fast tier that a stronger model may cure gets the retry too); amended by 0780 (the commit also gets the retry after main fixes its tests)
date: 2026-12-30
amends: 0178 (a second fix task on one head, after one that pushed nothing), 0293 (a text answer to findings that need a fix gets one retry, not a failed task)
---

# 0708 — A fix task that pushed nothing records why and runs once more on the same head

AI-1391.

## Cause

On Dec 29 and 30 the fix tasks of three medi PRs (543, 545, 546) ended with their publish job skipped and no commit. The executor skips that job when the agent's result holds nothing to push: it claimed fixes without changing a file, or its change failed the project's checks. The one report quoted on the ticket says "I answered the two open adversarial-review findings". A fix task never runs twice on one head (ADR-0178), and Autopilot has no rule for a failed fix, so the PRs sat red and their file leases held back ten Ready tickets.

## Decision

- **Cause:** a fix task that ends with no commit pushed records `no_change` (the agent left nothing to push) or `push_failed` (there was a change and the executor didn't push it), with the executor's reason first, else the agent's.
- **One retry:** when a retry can cure it, one more fix task starts on the same head, inside the PR's cap of 2, told in fixed words that blockers, security findings and failed checks need a code change (Andy, Dec 30). Curable: a text answer or a claimed fix with no change, a cancelled publish job, a push GitHub's API limit refused, a rejected result, a failure with no known cause.
- **GitHub's API limit:** that retry waits 60 minutes, since the limit resets hourly and a retry at once would hit it again. A dispatch is queued for then.
- **The PR moved on:** when the push was refused because the PR got a new commit, was closed or was merged, nobody is flagged and no retry is promised. The dispatcher looks at the PR: a new head's own checks decide, and a closed or merged PR needs no fix.
- **Not retried:** the agent's own "couldn't fix", project checks that failed on its change, a protected path, a platform fault (it files its own fix), a usage limit, a timeout, a cancelled task, a fix after a stopped update from main.
- **Text answers:** an answer to findings that need a fix ends the task `not_fixed`, not failed. It never clears them. Answers to a should-fix or question still go to the review, as ADR-0293 says.
- **Then Andy:** a retry that pushes nothing either flags the ticket. With the cap already spent, the `fix_cap` rules apply at once (follow-up tickets, one fresh build, or Andy).
- **Who waits:** both rows name the Ready tickets the PR's file lease holds back, first 5 and the count.

The fix dispatcher starts the retry, as for platform stops (ADR-0674), so it runs with Autopilot off too.

## Consequences

- Good: a red PR no longer waits for Andy because an agent wrote words instead of code.
- Bad: up to one more task per head that ends in text twice. The cap per PR doesn't change.
- The executor's reasons are matched by its fixed sentences. An agent that copies one gains only that retry.
- Managed projects get it with no change: the control plane runs these tasks for every project.
