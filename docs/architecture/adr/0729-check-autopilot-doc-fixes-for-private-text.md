---
title: Autopilot checks doc fixes for private text before the docs PR publishes them
status: proposed (accepted when Andy merges AI-1463's PR)
date: 2026-12-31
amends: 0709 (a fix that may hold private text is not sent)
---

# 0729 — Autopilot checks doc fixes for private text before the docs PR publishes them

## Context

ADR-0709 lets Autopilot send the weekly review's Architecture fixes as a docs PR with no click from Andy. The text is written by an agent and nobody has read it. In a public repo, opening the PR already publishes it; closing it takes nothing back. The security review of PR #1317 raised this.

## Decision

1. Before the PR opens, each fix's text is checked for known secret shapes, email addresses, and links to a host the repo's docs don't already link to. "The repo's docs" here means the brief and the files behind the Product and Architecture sections, on the default branch.
2. A match sends nothing. The project keeps the save time of the newest held fix (`docFixesPrivateAt`), the row stays Andy's and "Why you" says why without quoting the match. Newer fixes are checked again. Text is never redacted or edited.
3. A check that can't run sends nothing and is tried again on a later pass.
4. Merge all leaves out docs PRs Autopilot opened: merging one takes a click on that PR.
5. PRs Andy sends himself are not checked.

## Consequences

- Good: the common leaks stay private, at no model cost.
- Bad: it matches patterns only; private text written another way still gets out, such as a password of letters only.
- Bad: a host named only in a folder section (the ADRs, feature docs) counts as new, so such a fix waits for Andy. Reading every doc on each send would cost hundreds of GitHub calls.
