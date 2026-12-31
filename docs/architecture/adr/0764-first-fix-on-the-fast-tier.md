---
title: A PR's first fix task runs on the fast tier, and a failed one steps up once
status: proposed (AI-1507; accepted when its PR merges)
date: 2026-12-31
amends: 0708 (what the one retry covers), 0062 (a tier pin on fix tasks)
---

# 0764 — A PR's first fix task runs on the fast tier, and a failed one steps up once

AI-1507.

## Cause

Fix tasks ran on the tier of the ticket's size, so a lint slip on a size M ticket used Opus. Most first fixes are small. The one fix eval case passed 6 of 6 times on Opus and 4 of 4 on Sonnet, at about 28% lower cost.

A weaker first try fails more often for reasons a stronger model can cure. ADR-0708 retries none of those, so they would all reach Andy.

## Decision

- **First fix:** a PR's first fix task runs on the fast tier. A later one runs on the tier the PR's build ran on, or the ticket's own tier when no build task made the PR (a session's PR).
- **Step up:** when that first fix pushes nothing because the agent couldn't fix it, its change failed the project's checks, or it ran out of turns or time, ADR-0708's one retry runs on the build's tier. This includes a task the watchdog ended past its deadline.
- **Only upward:** the step up needs a stronger tier (strong or frontier) with another model. Otherwise Andy is asked, as before.
- **Still not retried:** a protected path, a blocker the agent reported, a platform fault, a usage limit, a task cancelled by hand, a fix after a stopped update from main.
- **After a stopped update from main:** that fix starts on the build's tier, because it is the update's last try (ADR-0664).
- **Pins:** a model pin on the ticket or its epic still wins, and so does a Building group set to one tier. A ticket's or epic's tier pin (ADR-0062) no longer sets a fix task's tier, except a later fix on a session's PR.

## Consequences

- Good: most fixes use less of the subscription quota, and no setting is added.
- Bad: a failed first try costs one of the PR's 2 fix tasks. The cap doesn't change.
- One easy eval case is weak evidence. A revert undoes the change.
- Managed projects get it with no change: the control plane runs these tasks for every project.
