---
title: The merge mode decides whether PRs merge unread, on every route and in the security review
status: proposed (accepted when Andy merges AI-1466's PR)
date: 2026-12-31
amends: 0042 (no workflow turns on auto-merge for npm updates), 0197 (what the system review may record as accepted)
---

# 0735 — The merge mode decides whether PRs merge unread, on every route and in the security review

## Context

Security finding R23 said sessions merge PRs to `main` without Andy reading them. Andy, 2026-12-30: "agreed, but this should really be a configuration option on each project." The option exists: the merge mode (ADR-0124). Two things didn't follow it.

- `dependabot-auto-merge.yml` turned on GitHub's auto-merge for npm patches and minors without reading the mode, so an update could merge on a Manual project. The gate, the merge queue, `merge_pr` and the App's own PRs all read it already.
- The weekly security review raised the risk whatever the mode said.

## Decision

1. **The merge queue is the platform's only merge route.** It already takes Dependabot's npm updates by the merge mode (ADR-0485). The workflow no longer turns auto-merge on. It runs once when it lands on `main` and turns off what its older version turned on; auto-merge a person turned on stays. It keeps its file name because an update never deletes a file from a managed repo. A coordinator script that merged with Andy's token whatever the mode is deleted. A test fails if a workflow, action or script merges a PR; the one exception is the setup command, which asks the person running it first.
2. **Settings says what each mode accepts,** in one sentence per mode, on the web and over MCP.
3. **The security review records the risk from the setting.** `GET /github/system-review-model` also answers the merge mode. CI, not the review's agent, writes one fixed risk, `R-AI-1466`: `accepted` on Low risk and Merge when green, `open` on Manual. An edit by the agent is dropped, so its text can't mark a risk accepted. If the mode can't be read, the file stays as it was.
4. **Accepting covers both parts:** the platform's merges, and a session that merges directly with Andy's GitHub sign-in. No setting can stop the second, so on Manual it is an open finding: there the choice and what can happen disagree.
5. **MCP still only makes the mode stricter** (ADR-0124). Loosening is one click on the web, and sessions read untrusted text while signed in as Andy.

Andy accepted 4 and 5 on 2026-12-31.

## Options considered

- **Keep the workflow and have it ask the platform for the mode.** Rejected: two merge routes to keep in step.
- **Let the review's agent set `accepted`.** Rejected: text it reads could talk it into accepting another risk.
- **Mark the finding dismissed in the app when the review is recorded.** Rejected: the repo's risk file would still say open, and a dismissal carries to later reviews after the mode is made stricter.

## Consequences

- npm updates merge a few hours later than before, at most 10 a day per project, and deploy when they merge, because the App makes the merge.
- A Manual project gets one high finding it can close only by dismissing it or loosening the mode; the setting can't show whether sessions still hold a sign-in that can merge. A dismissal with a reason counts as accepted for the milestone gate.
- A managed repo keeps the old workflow until its platform update PR merges, and the setup command writes the old one until its pinned tag moves past this change.
