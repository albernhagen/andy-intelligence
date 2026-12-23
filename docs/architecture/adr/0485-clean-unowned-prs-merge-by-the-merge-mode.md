---
title: Clean unowned PRs merge by the project's merge mode
status: proposed (accepted when Andy merges AI-992's PR)
date: 2026-12-23
amends: 0475 (an owner ticket now puts its clean PR in the merge queue), 0223 (a PR naming no ticket also joins under low-risk), 0116 (who merges a Dependabot npm PR: the merge queue through its owner ticket)
---

# 0485 — Clean unowned PRs merge by the project's merge mode

AI-992. Since ADR-0475 every unowned PR (one no ticket names, opened by Dependabot, the App or a ticket-less Claude session) gets an owner ticket in Ready for review, but the merge queue only took PRs that name a ticket, so a green Dependabot bump still waited for Andy's click.

## Decision Outcome

The merge queue judges a PR that names no ticket through its owner ticket (`ownerTicketOf`: in Ready for review, its latest linked PR is this one; a baseline update PR keeps ADR-0372's path). The usual merge verdict applies under the ticket's merge mode, plus these rules from ADR-0116, all from GitHub's facts (`unowned-merge.ts`):

- every check run on the head finished and passed, not only the required ones; otherwise it waits as a pending or failed check;
- on a bot's or the App's PR, every commit is the listed author's own and signed by GitHub (a ticket-less session PR is exempt, like a ticket's session PR under ADR-0223, since its update-from-main commits aren't its author's);
- a bot's PR only when Dependabot opened it and it is in the `npm` class: every `package.json` change a patch, or a minor of a 1.0+ package, and only manifests and lockfiles change.

A PR outside these gets the new wait reason `bot_merge_class`, one of Andy's merge reasons, so his Merge button waives it. The automatic offer (ADR-0223) takes these PRs under `all-clean` and also `low-risk`, never `manual` or no mode; a ticket's session PR still joins only under `all-clean`. The check webhook offers it under `all-clean`; the hourly unowned PR sweep offers it under either mode, so a check delivery under `low-risk` still makes no GitHub reads for a session branch. A clean one that changes owner-merge files flags its owner ticket Needs-you `pr_unowned` at once, naming the files. The queue never updates these branches: a conflict leaves the PR out until its author rebases it. Merging moves the owner ticket to Done (ADR-0475, unchanged).

### Consequences

- Good: routine bumps and the App's PRs merge without Andy and run main's checks and deploy, as ADR-0116 planned. One in, one out: no new Needs-you reason (`pr_unowned` gets a sharper note); the Dependabot Actions workflow is retired by AI-163, not here.
- Bad: under `low-risk` a Dependabot bump still waits, because the high-risk list names `package.json` and lockfiles; ADR-0116 expected it to merge. The mode's list wins; changing it is Andy's call.
- Caps: ADR-0116's 10 automatic merges per project per day, counted per instance over every PR naming no ticket (`UnownedMergeCap`); past it the offer answers `capped` and a queued one isn't merged; a merge GitHub refuses gives its slot back; Andy's Merge button isn't counted. The count is best-effort: it lives in memory, so a restart, a deploy (which a merge can trigger) or a second instance starts it again. That is enough because it is a backstop, not the main limit: the merge queue merges one PR at a time per repo, each only with every check passed, both reviews and a green main, and Dependabot opens npm PRs weekly, grouped, at most 5 open. A durable count (a store with compare-and-set, like the merge queue record) is the follow-up if volume grows.
- Accepted: install scripts in a new package version aren't detected (R-AI-992).
