---
title: The secrets check gates an empty preview environment and lets a closed PR's close run through there
status: proposed (AI-1299; accepted when Andy merges its PR)
date: 2026-12-28
amends: 0596 (a fourth environment the secrets check approves, and the one closed-PR case), 0608 (new-project setup creates one more empty environment)
---

# 0636 — The secrets check gates a `preview` environment

AI-1299. PR previews deploy unmerged PR code to Cloud Run. Before the preview deployer's credentials can be tied to an environment, that environment must exist in each managed repo with the App's secrets check (ADR-0596) as its protection rule. Today the deployer is bound to every same-repo `pull_request` run (R-AI-1280's residual).

## Decision

- **`preview` joins `GATED_ENVIRONMENTS`.** It is approved on the same terms as `agent`, `review` and `plan`: the default branch's own commit, or open same-repo PRs into the default branch, at the run's commit, that change no protected path.
- **New-project setup creates `preview` empty** (no secret, no branch rule) in each managed repo and adds the App as its protection rule, as it does for `review`. It never changes an existing `preview`, so rules Andy added stay. A refused rule (a plan without custom rules) is logged and the rest of the setup finishes.
- **One closed-PR case, in `preview` only.** Removing a preview's tag runs on the PR's close event, after the PR is closed or merged. GitHub's run data says only `pull_request`, not `closed`, so the gate approves a closed PR's run in `preview` only when its trigger is `pull_request` and the run was created at or after the PR's close time (Andy's pick). Every other check still applies: same repo, into the default branch, head equal to the run's commit, no protected path. A closed PR's run in `agent`, `review` or `plan` is refused as before.

## Consequences

- Nothing names `preview` yet: binding the deployer to it and changing the preview workflow are follow-ups, so no run changes today.
- A closed PR's run started by another action after the close (a label added, say) is also approved in `preview`. It runs the same commit the gate already approved while the PR was open, so it gains nothing new; a re-run of a run from before the close keeps its creation time and is refused.
- Undo: remove `preview` from `GATED_ENVIRONMENTS`; the environments stay, and the gate then refuses every run there.
