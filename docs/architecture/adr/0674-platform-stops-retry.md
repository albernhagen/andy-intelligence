---
title: A fix or update from main the platform stopped runs once more when the platform works again
status: proposed
date: 2026-12-30
amends: 0178 (a second fix task on one head, after a platform stop), 0280 (a platform stop's one retry needn't wait 24 hours)
---

# 0674 — A fix or update from main the platform stopped runs once more when the platform works again

AI-1394.

## Cause

On Dec 29 PR 1250 made the executor's post-agent check run type `bash /tmp/agent/sync-checks.sh`, which Claude Code's permission profile refused. Every fix task and update from main on every project then ended with nothing pushed ("the check ran a different command"). PR 1262 (AI-1380) fixed the executor, but nothing started those tasks again: a fix task never runs twice on one head (ADR-0178), and a stopped update from main waits 24 hours (ADR-0280). PRs such as 1266 and 1269 sat red, flagged to Andy and holding their file leases, so the Ready tickets behind them couldn't build.

## Decision

- **Platform stop:** a fix task `not_fixed`, or an update from main `checks_failed`, whose reason is the executor's "ran the project's checks after the agent and they did not pass (…)" with a problem saying its check run broke before the checks ran: no execution log, the check used another tool, made more than one Bash call, ran a different command, the Bash call has no result or failed in the sandbox, or the checks did not run. "The checks didn't all pass" and "the check run changed .git" stay the PR's.
- **Works again:** a fix or update from main in the same project that started after the stop pushed (the executor publishes only when its check run passed), or 6 hours passed.
- **Fix task:** the first platform stop on a head flags nothing; the ticket comment says it retries on its own. Once the platform works again the fix sweep (hourly, and on every check result) starts one more fix task on that head. A head's first platform stop doesn't count against the PR's 2 fix tasks; the retry's stop does. A second fix on the head is final: it flags as before.
- **Update from main:** the first platform stop on a head starts no second-route fix (ADR-0664) and flags nothing; its one retry (ADR-0280) runs once the platform works again instead of after 24 hours.
- Every other cap still applies: the project's dial, the cap across projects, quota, pause, builds off, 3 updates a day per PR.

## Consequences

- Good: a platform bug no longer strands every red PR after it is fixed; Andy isn't flagged for the platform's fault on the first try.
- Bad: at most one more task per stopped head. The reason text is the executor's, but an agent's own `not_fixed` reason could copy it; that buys it the same one extra task per head, under the same caps (R-AI-1394).
- Managed projects get it with no change: the control plane runs these tasks for every project.
