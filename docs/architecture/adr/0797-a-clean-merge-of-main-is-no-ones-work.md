---
title: A clean merge of the default branch counts as no one's work when the App closes its own PR
status: proposed (AI-1571; accepted when its PR merges)
date: 2027-01-01
amends: 0231 (which commits stop a close), 0512 (which PRs Undo closes)
---

# 0797 — A clean merge of the default branch counts as no one's work

AI-1571. The App closes some of its own PRs and deletes their branches, only while every commit is its own (ADR-0231), so no person's work is lost. GitHub's "Update branch" button adds a merge commit in the person's name. On 2027-01-01 that stopped the fresh build of two MEDI PRs (#859, #853), and their file leases held every Ready ticket in MEDI.

## Decision

- **One rule for every automatic close** (`CodeHost.appOnlyHead`, which `closeProposal` checks): the fresh build, Undo of an Autopilot PR, a replaced platform files update, a red config proposal and a conflicting packages PR.
- **A commit by someone else counts as no one's work only if all of these hold:**
  - it has two parents, one on the PR and one that the default branch contains;
  - its files, by Git object id and mode, are exactly the clean merge of the two. The platform works that out itself from their trees and, for a file both sides changed, from GitHub's patches. The commit's message, author and signature are not used.
- **Refused when it can't tell:** a failed or cut-short read, a file deleted on one side and changed on the other, both sides changing touching lines, a file with no patch, or a mode other than a plain file's on a file both changed.
- **Caps** (ADR-0191): at most 5 such merges on a PR and 10 files changed on both sides per merge; more is a refusal.
- The close is still pinned to the head the caller judged, and refuses a fork or a closed PR.

## Rejected

- **Trusting the merge commit's message or a GitHub signature:** a hand-resolved conflict has the same ones.
- **Asking GitHub to merge the two parents:** its merge calls write a branch.
- **Keeping the App-only rule:** a person who presses "Update branch" leaves the ticket waiting for Andy and its lease held.

## Consequences

- The App can now delete a branch a person pushed to, when all they added is merges of the default branch. Those merges can be made again; no file content is lost.
- The App's merge rules are unchanged (ADR-0485): a person's merge commit still stops a PR that needs only the App's commits from merging on its own.
- Risk: [R-AI-866](../../security/risks/R-AI-866.md).
