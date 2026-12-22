---
title: Merge all is a web-only bulk owner merge, pinned to the heads Andy saw
status: proposed (AI-979; accepted when Andy merges its PR)
date: 2026-12-22
amends: 0157
---

# 0433 — Merge all is a web-only bulk owner merge

AI-979. The To merge group can hold many green PRs only Andy may merge. Merge all clears them with one click.

## Decision Outcome

- `POST /api/needs-you/do-all/run` with cluster `merge` is a second route that gives owner approval (ADR-0157), up to 20 PRs per click. Each merge uses the same service, caps, queue and diff-pinned approval as the Merge button.
- Web only. The route is the only caller passing `via: "web"`; MCP `act_on_group` previews and refuses a run. The guard is that default parameter plus the MCP grant not reaching `/api`, as for the Merge button.
- The preview shows each PR's hold reason and protected files, and pins the head commit it was shown at. The run skips a PR whose head moved, or that has no pin.

## Consequences

- One click can approve several protected-file PRs. Andy sees the reasons and files first; a later push cannot ride on the click.
