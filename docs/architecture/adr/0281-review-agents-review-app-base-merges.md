---
title: The review agents review a base-branch merge the App pushes when its verdict can't carry
status: proposed
date: 2026-12-10
amends: 0140 (a qualifying-shape App merge that can't carry is reviewed, not failed)
---

# 0281 — The review agents review an App merge of the base branch that can't carry its verdict

AI-789. Update-from-main tasks (ADR-0246) resolve conflicts, so their merge changes the PR's own diff. ADR-0140 then fails both review checks as "not reviewed" until a person pushes or Andy adds the override labels. PR 765 hit this twice on Dec 10. Andy wants neither the made-up push nor the labels.

## Considered Options

1. **Let the App start a review of its own merge of the base branch** when the verdict can't carry.
2. **Carry the verdict over any App merge.** Free, but a conflict resolution is new code nobody reviewed.
3. **Keep ADR-0140.** Every conflict sync needs a push or labels.

## Decision Outcome

Option 1. `scripts/review-carry.mjs` first checks the head's shape: a merge whose second parent is on the base branch. If the verdict carries (ADR-0140's rules), it still carries. If the shape holds but the verdict doesn't carry (no earlier review, an unreviewed commit before the merge, an earlier verdict that didn't pass, or a changed PR diff), the mode is `review` and `agent-review-prepare` sets `allowed_bots` to `resync-bot` for that run only. Any other App push (not a merge, or a merge of a commit not on the base) stays `unavailable` and fails, as before.

What the agent reads: when its last review covered the merge's first parent, `.review/merge-resolution.diff` (`git show --remerge-diff`: what the merge changed against git's automatic merge, so the conflict resolutions; empty for a clean merge) takes the place of `new-commits.diff`, which would be all of main. Otherwise it reviews the whole PR.

### Consequences

- PRs updated from main get a real verdict on the new head without a person. Clean merges still carry for free.
- The App can start a review agent run holding the Claude token on any same-repo PR, not only its own branches, but only for a merge of the base branch it pushed. Risk R-AI-789.
- Quota: one review per role per conflict sync. Syncs run only on conflicts (ADR-0222) and are capped per PR and per day (ADR-0246).
- Managed projects get it with the next baseline pin: the change is in the pinned action, script and procedures; their workflows already pass `resync-bot`.
