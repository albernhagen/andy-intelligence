---
title: The open-PR cap counts only PRs waiting on Andy
status: accepted
date: 2026-12-22
amends: 0079 (cap on waiting PRs)
---

# 0461 — The open-PR cap counts only PRs waiting on Andy

AI-1130. ADR-0079 stops auto-build in a project once its agent PRs in Ready for review plus its agent tasks in flight reach 10 (`MAX_PRS_WAITING_PER_PROJECT`). It counted every in-review ticket whose build opened a PR, whatever the PR waited on. So PRs with failed checks and a fix task running, or with checks still running, filled the cap and auto-build sat idle while nothing waited on Andy.

## Decision Outcome

The cap counts an agent PR only when it waits on Andy: the merge gate's recorded wait on the build that opened the ticket's latest PR is `your_merge` (`agentPrWait` in `packages/domain/src/pr-wait.ts`). One function, `waitsOnAndyForCap` in `packages/domain/src/dispatch-caps.ts`, decides it for both the dispatcher and the dry run (`nextUp`, Board → In flight), so they can't drift. It reads what the gate already recorded on the agent task: no GitHub read is added to dispatch.

Not counted, because the platform settles them on its own or no one has judged them yet: failed checks, a review finding (a fix task answers it; the merge gate treats it as being fixed), checks running, a draft, an update from main, a red main, merging, not judged, unknown.

The limit stays at 10, and agent tasks in flight still count, since each may open a PR.

### Consequences

- Good: fix tasks and running checks no longer idle auto-build; the cap again limits what Andy has to review.
- Bad: more agent PRs can be open at once. PRs the platform is fixing don't count, so their number is bounded only by the dial, the global cap and each PR's fix and sync caps (ADR-0178, ADR-0083).
