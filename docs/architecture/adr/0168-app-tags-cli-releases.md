---
title: The control plane App creates the baseline CLI's release tag on merge; it may create v* tags in the source repo only, never move or delete them
status: accepted
date: 2026-12-01
---

# 0168 — The App tags baseline CLI releases on merge

AI-416: Control plane tags baseline CLI releases on merge. Andy chose this on 2026-11-30 ("Control plane tags on merge"); tagging must never be a manual step.

## Context and Problem Statement

Every printed baseline command runs the CLI pinned to a release tag (`BASELINE_CLI`, R-AI-409). Until AI-416, Andy had to tag the merge commit by hand after a PR bumped the pin. Until he did, every printed command failed. `protect-release-tags` let only repo admins create, move or delete `v*` tags, so nothing else could do it.

## Decision Outcome

| Topic   | Decision                                                                                                                                                                                                                                                                                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Trigger | The GitHub webhook for a PR merged into the source repo's default branch (redeliveries too: creating is idempotent; the source repo is the one `BASELINE_CLI` names).                                                                                                                                                                                                          |
| Tag     | `BASELINE_CLI` in `platform/baseline/files.mjs`, read at the merge commit (never the PR head). Only `vMAJOR.MINOR.PATCH`, and only when the pin names this repo.                                                                                                                                                                                                               |
| Write   | `CodeHost.createReleaseTag`: `POST git/refs` with `refs/tags/<tag>` at the merge commit's SHA. If the tag exists, nothing changes (a tag never moves); one on a commit the merge commit lacks is logged as an `ERROR` (`off-main`). Failure is logged; a redelivery, or the next merge (then on that later commit, which still pins it), tries again while the tag is missing. |
| Rules   | `protect-release-tags` now holds update, deletion and non-fast-forward (admin bypass only). The new `create-release-tags` holds creation: admins on every repo; on the source repo also the App (`Integration`, by its id from the `release_tag_app` slug).                                                                                                                    |
| Scope   | Managed repos get both rulesets with no App bypass. The App gets no new permission: `contents: write` already covers refs.                                                                                                                                                                                                                                                     |

### Consequences

- Good: a merge that bumps the pin is tagged within seconds; no runbook step, no window where printed commands fail.
- Bad: the App can now create a `v*` tag on the source repo. It reads the name only from a merged commit on `main`, which `protect-main` guards (checks, both reviews), so a tag points only at reviewed code. A stolen App key could create a new tag on any commit, but can't move the tag Andy's commands already pin (R-AI-416).
- `apply` on the source repo needs one more read: `GET apps/<slug>` (public) for the App's id.
