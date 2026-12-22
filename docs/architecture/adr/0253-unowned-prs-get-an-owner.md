---
title: PRs no ticket owns get a fix task or an owner ticket
status: proposed, amended by 0475 (the owner ticket is the agent's, every kind gets one and a red App or session PR a fix)
date: 2026-12-10
amends: 0246 (a ticket-less session PR's owner ticket takes its update from main)
---

# 0253 — PRs no ticket owns get a fix task or an owner ticket

AI-730. On Dec 10 three PRs sat for days with nobody on them: Dependabot's minimatch bump (PR 640, 61 hours, its review checks cancelled), Dependabot's dev-dependency group (PR 703, red for 10 hours) and the App's weekly security review (PR 664, 48 hours). Fix tasks (ADR-0178) and updates from main (ADR-0246) act only on a PR a ticket owns, and Needs-you lists tickets, so these PRs were invisible. ADR-0246 also left session PRs with no ticket out.

## Decision

- **Unowned:** an open, non-draft, non-fork PR into the default branch whose head branch and description's first line name no ticket key of the project (the rule the PR webhook uses), not on `agent/`. Three kinds count: another bot's (Dependabot), the control plane App's own, and a `claude/<name>` session branch. A person's other PRs are theirs and are left alone.
- **A bot's red PR gets a fix task:** a required check on its head that failed (`failure`, `timed_out`) over 2 hours ago files one `bug` ticket, "Fix bot PR #N: `<check>` is red", and starts its build like a red main's fix (ADR-0225): the agent makes the same change from main plus the fix in its own PR and doesn't push to the bot's branch (Dependabot closes its PR once main has the version). One per PR, ever; 3 per repo per rolling 24 hours, its own cap so a noisy bot can't use up red-main fixes. Past it, or when the build can't start: Needs-you `bot_pr_fix` with Start fix build. The App's own PRs never get one: their content comes from the platform, so a fix belongs in project AI.
- **A ticket-less session PR in conflict gets an owner:** a Backlog chore owned by Andy (`assignee: me`), linked to the PR, and the ADR-0246 update from main runs on it with the same caps and stopped-head rule (`SyncRuns.updateOwnedPr`). A stopped update flags `sync_stopped` on that ticket.
- **Anything unowned open over 24 hours is in Needs-you:** the owner ticket (filed now if it doesn't exist) is flagged `pr_unowned` with a note naming what the PR waits on (a conflict, which check failed, which check never passed, or a review or merge) and how to settle it; its action opens the PR. Not while a bot fix ticket for it is open. The flag is written again only when that note changes, so Andy clearing it holds until the reason changes.
- **Settled by the PR:** a merged PR moves its owner ticket to Done, a closed one to Cancelled: on the close webhook, or on the next sweep from the open-PR list (a missed delivery).
- **When:** hourly per project per instance, on any recorded webhook delivery from its repos, like the ticket PR sweep (AI-537). Every project's repos, managed ones included: it is the control plane's.
- **Caps (ADR-0028, ADR-0191):** one open-PR list read per repo (the 100 newest), at most 10 PRs read in detail and 5 tickets filed per project per run, PRs open under 2 hours skipped, the project's tickets listed only when an unowned PR is old enough to act on, one Backlog list for settling.

## Consequences

- A stale bot or App PR becomes one Needs-you row with one button, instead of nothing.
- A Dependabot PR that stays red costs at most one agent build.
- The webhook's sweep slot does a little more work; it runs after the delivery is answered if it takes over 3 s.
- PR text is untrusted: titles are never read; branch, author and check names reach a ticket only when they match a plain pattern; forks are never acted on. Risk: [R-AI-730](../../security/risks/R-AI-730.md).
