---
title: The unowned-PR sweep closes superseded PRs, judged from the code host's facts only
status: proposed (accepted when Andy merges AI-991's PR)
date: 2026-12-22
amends: 0475 (what the sweep does with an unowned PR), 0253 (the sweep now closes PRs other than the App's config proposals)
---

# 0479 — The unowned-PR sweep closes superseded PRs, judged from the code host's facts only

AI-991. Old bot PRs whose change already reached main, or that a newer bump replaced, sat open until Andy closed them by hand. The unowned-PR sweep (ADR-0253, ADR-0475) owned them but had no way to close one, except the App's own config proposal (AI-1042), whose close path (`closeProposal`) refuses any commit that isn't the App's.

## Decision

- **Superseded means one of two things**, decided from the code host's facts, never a PR's title or description:
  - (a) **its change is already on main**: GitHub's trial merge of the PR's listed head onto the default branch's current tip has that tip's own tree, so merging would change no file. Any unowned kind (bot, App, session). A conflict, no trial merge yet, a trial merge on an older tip or another head: unknown.
  - (b) **a newer PR replaces it**: another open unowned PR by the same bot login changes every file this one changes, and each `package.json` or `go.mod` entry this one bumps it bumps to a strictly newer plain dotted version. A manifest patch line that isn't a plain entry, a missing patch, a rename, an added or removed entry, or a non-plain version (prerelease, range, pseudo-version): unknown. Bots only.
- **Unknown leaves the PR open**; the sweep goes on with it as before (fix ticket, update from main, Needs-you).
- **The close**: a new `CodeHost.closePullRequest` closes, then comments (best effort, so a failed close never repeats a comment), refusing a fork or a head that moved since the list read. It never deletes the branch: the branch is the bot's or the session's. The owner ticket is Cancelled with the reason. The comment is fixed wording; (b) names the newer PR's number and URL.
- **Caps** (ADR-0028, ADR-0191): at most 3 PRs closed per project per sweep, config proposal closes included (`MAX_CLOSES`, which replaces `MAX_RULES_CLOSES`); at most 6 changed-file lists with patches read per sweep; (a) costs three small reads per PR already read in detail (`MAX_PR_READS` unchanged). A cap only delays a close to the next hourly sweep, so it is logged.

## Not changed

- Which PRs are unowned (`unownedKind`), the App's `closeProposal` path, fix tickets, updates from main and Needs-you flags.
- Workflow-action bumps and other ecosystems are never judged replaced (only `package.json` and `go.mod` entries are read); they can still close under (a).

## Consequences

- Dependabot's replaced bumps and PRs already on main close themselves within an hour of being judged, with a comment saying why.
- Closing a Dependabot PR makes Dependabot ignore that version; the newer PR or main already has a later one.
- Risk [R-AI-991](../../security/risks/R-AI-991.md).
