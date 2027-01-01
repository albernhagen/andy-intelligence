---
title: A red main is fixed first, a PR queued or not, and fix tasks wait for it
status: proposed
date: 2027-01-01
amends: 0220 and 0225 (the re-run and main's fix no longer need a queued PR), 0178 (a fix task waits while main fails the same)
---

# 0793 — A red main is fixed first, a PR queued or not, and fix tasks wait for it

AI-1566.

## Cause

On Jan 1 medi's `main` failed its `check` job at 03:47 UTC. At 04:03 there was no fix ticket for it. Instead, fix tasks had started on PRs 832, 833 and 834, and the one on 832 ended with "`main` needs a fix first" in Needs-you. Main's re-run and fix (ADR-0220, ADR-0225) ran only while a PR was in the merge queue. A PR whose check fails never joins the queue, so when main's failure shows on every PR nothing started the fix. The fix tasks never looked at main.

This is read from the code; medi's queue record and logs weren't read.

## Decision

- **Trigger:** a required check finishing on main's latest commit starts or settles the same round, with no PR queued too. A workflow that ends red there does as well, because GitHub refuses to re-run a job while its workflow runs. The hourly open PR pass does the same for a missed event, also when no PR is open.
- **First failures:** a check that fails for the first time during the round is re-run before it counts. If GitHub still refuses after 30 minutes, it counts as red.
- **A commit that is no longer the latest** only settles a pass (the flaky-check ticket). Whether main needs a fix is the newer commit's to say.
- **Hold:** before a fix task starts, the PR's failed required checks are compared with main's. All red there for the same reason: nothing starts, the ticket isn't flagged, and an agent PR records `prFix.waiting = main_red`. Same reason: every failing test file the PR's log names, main's names too, or neither log names one.
- **Main counts as red** while its re-run goes, and while a newer commit's check has no result yet.
- **Release:** once main passes, GitHub merges main into the waiting PRs, at most 10 a pass. A fix starts only if the new commit's checks fail.
- **Never held:** the "Fix main" ticket's own PR; a PR with another failed check, an open finding or a test file only it fails; any PR while main's checks can't be read (logged).
- The stall repair and its ladder leave a held PR alone.
- Caps don't change: one open main fix per repo, 3 per repo per 24 hours.

## Rejected

- Hold every red PR while main is red: a PR with its own failure would lose hours.
- A stored list of waiting PRs: the PR's build run already keeps why its fix waits.
- Store a session PR's wait: it has no record of its own (ADR-0560). It is kept in memory; after a restart its fix may start as before.

## Consequences

- Good: a broken main gets one fix within minutes, and no agent tries to fix it from a PR.
- Bad: a PR whose own failure looks like main's waits until main is green. Its checks then run again and its fix starts.
- Bad: when main passes on its re-run alone, a PR that already has that commit can't take main in, so its fix starts as before.
- Risk: [R-AI-615](../../security/risks/R-AI-615.md). Managed projects get it with no change: the control plane does all of it.
