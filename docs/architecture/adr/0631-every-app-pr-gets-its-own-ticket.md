---
title: Every PR the App opens gets its own ticket, whose key starts the PR title
status: proposed (AI-1310; accepted when its PR merges)
date: 2026-12-28
amends: 0253 (PRs no ticket owns get an owner), 0475 (every unowned PR gets an owner ticket)
---

# 0631 — Every App PR gets its own ticket

AI-1310. Andy (Dec 28): every PR title, here and in managed projects, starts with `KEY: …`. AI-1309 made the `release-note` check fail titles without a key but skipped bots, because the App's own PRs (platform files, architecture seed, sections, ESLint layers, config proposals, follow-ups, Improve, the security review) had no ticket.

## Decision

- **At open:** the control plane files a chore "App PR: `<title>`" in the repo's project before the App opens a PR, opens it as `KEY: <title>`, then links the ticket, adds its `PR: <repo>#N` line and moves it to Ready for review. The description is written from the plain title first, so the key is only in the title: the PR stays "unowned" (no key in branch or first line) and keeps every unowned-PR rule (merge queue offer, fix or close, Needs-you after a day, supersession).
- **It is an owner ticket** (amends ADR-0253, ADR-0475): `isOwnerTicketFor` matches it by its `PR:` line. The PR merging moves it to Done, closing moves it to Cancelled, like the sweep's owner tickets; not the linked-PR flow's In progress + Needs-you, since a closed App PR (replaced, superseded) needs nothing.
- **No ticket, no PR:** a ticket that can't be filed stops the PR; each caller reports it as it reports a failed PR.
- **Backstop:** the hourly unowned-PR sweep gives any open App PR without a key in its title (opened by a workflow, by the executor, or before this change) its owner ticket at once and retitles it (`CodeHost.retitlePullRequest`, App-authored open PRs only, at most 5 per project per run).
- **The check** stops skipping bot authors. Dependabot still skips the whole check.

## Consequences

- One more Board row per App PR (Ready for review while open, then Done or Cancelled). Andy chose filing over exempting App PRs; exempting them again is a one-line change in the check.
- A workflow-opened App PR (weekly security review, Improve) fails the title check until the next sweep retitles it, up to about an hour.
- Managed repos get the stricter check only with their next platform files update, which the deployed App opens with a key; older open App PRs there are retitled by the sweep.
