---
title: A commit whose fix task already ran again on a stronger model also gets the retry after main fixes its tests
status: proposed (AI-1547; accepted when its PR merges)
date: 2027-01-01
amends: 0708 (a fix task that pushed nothing runs once more; now a second time once main fixes its tests), 0765 (a fix that had another try on its commit gets this retry too; one per PR is uncounted, was 2)
---

# 0780 — A commit whose fix task already ran again on a stronger model also gets the retry after main fixes its tests

AI-1547. Andy decided it: "Yes, allow both".

## Cause

A PR's first fix task runs on the fast model. When failing tests stop it, it runs once more on the same commit on a stronger model (ADR-0764). If `main` broke those tests, the second one stops on them too. ADR-0765 tries a stopped fix again once `main` fixes its tests, but not when its commit already had another try. So the PRs that broken tests on `main` hit first got no retry and waited for Andy.

## Decision

- **Both retries:** one commit can get the retry on a stronger model (ADR-0708, ADR-0764) and then the retry after `main` is fixed. The second works as ADR-0765 says: `main` is merged into the PR, its checks run on the merged commit, and a fix task starts there if they still fail.
- **Which tests:** those that stopped the second fix task or, when it ended another way, those that stopped the first. Any way of pushing nothing counts: it gave up, ran out of turns or time, hit a usage limit, or had its result or push refused. No retry follows a task cancelled by hand, or a second try on the same model.
- **By hand:** Andy's update from main is accepted on the flag of a second fix task that may get this retry, whatever ended it.
- **Count:** a PR gets at most 3 CI fix tasks: 2 counted and 1 uncounted. Only its first retry after `main` was fixed is uncounted (ADR-0765 allowed 2). It is stored on the fix task that was stopped (`fixRun.mainRetryAt`), which then isn't counted. A later commit can still get that retry, but its fix tasks all count. A commit's first platform stop stays uncounted, as ADR-0674 says.
- **Then Andy:** when the retry after `main` was fixed pushes nothing, the ticket is flagged Needs-you with the cause, and no other fix task starts on that commit. ADR-0708's retry doesn't apply there. The ones after a platform stop (ADR-0674) or a closed platform fix (ADR-0725) still do.
- **The note:** the Needs-you note for used-up fix tasks states how many ran, the uncounted one too.

## Rejected

- Raise the cap to 3 for every PR: most PRs that use 2 fix tasks need Andy, not a third one.
- Hold the Needs-you flag until `main` is fixed: nothing says it ever will be. The flag comes when the second fix task stops and clears when `main` is merged in, as with ADR-0765.

## Consequences

- Good: PRs that broken tests on `main` stopped twice move again without Andy.
- Bad: up to one more fix task per PR. It runs on the build's model.
- Bad: when the second fix task gave up for a reason of its own, its flag clears too, and the third may give up the same way.
- Managed projects get it with no change: the control plane runs these tasks for every project.
