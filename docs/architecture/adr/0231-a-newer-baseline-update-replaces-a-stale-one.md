---
title: A newer baseline update PR replaces the App's stale one
status: proposed, amended by 0797 (a clean merge of the default branch counts as no one's work)
date: 2026-12-08
amends: 0202 (one open baseline PR holds a repo)
---

# 0231 — A newer baseline update replaces a stale one

AI-633. Dec 8 managed-parity check: MEDI's update PR #12 (baseline `be0f086`, Dec 5) stayed open and red (it predates ADR-0206, so its review jobs refused the App and its body had no release note). ADR-0202 lets any open `baseline/*` PR hold a repo, so no newer update opened: 11 files from the Dec 5 to 7 merges never reached MEDI, and the only way forward was merging a red, stale PR.

## Decision

- An open **update** PR (`baseline/update-*`) whose commits are all by the one bot that opened it (the App) no longer holds the repo. The next update, automatic or Open update PR, opens at the source's current `main`, then the App comments "Superseded by #N" on the old PR, closes it and deletes its branch.
- Still holds the repo (automatic run answers `waiting`): the **registration** PR, an update PR with any other author's commit (someone pushed a fix), or a commit list the host cut short.
- Closing is best effort: a failure is logged, the new PR stays, and the old one can be closed by hand.
- Order: the new PR opens first, so a failed open closes nothing. The same branch (same source commit) is never replaced.
- The code host re-checks right before closing: the PR is open, its head is a branch in this repo still at the commit judged, and every commit is the App's own login. Otherwise nothing is written.

## Consequences

- A managed repo always has at most one update PR, at the newest baseline, so merging it brings every improvement so far.
- New port method `CodeHost.closeProposal`, using the App's existing pull-requests and contents write; it closes only a PR the drift service picked by the rules above.
- Caps unchanged (ADR-0191): the extra reads are one commit list per open update PR, inside the 5-repo, 20 s run.
- Risk: [R-AI-496](../../security/risks/R-AI-496.md).
