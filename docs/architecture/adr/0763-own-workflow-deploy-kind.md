---
title: A project's own deploy workflow is a third deploy kind, recorded from its runs
status: proposed
date: 2026-12-31
amends: 0114 (deploy kinds, the release contract, the Deployment record)
---

# 0763 — A project's own deploy workflow is a third deploy kind, recorded from its runs

AI-1515. ADR-0114 gave a project two deploy kinds: `none`, and `cloud-run` (one image, one service, deployed by the platform's `deploy.yml`). MEDI fits neither: its own `deploy-prod.yml` ships two images to two services on every app merge, and the platform records none of it.

## Decision Outcome

- **A third kind, `own-workflow`.** The project names its workflow file (`deployWorkflow`, a plain file name) and its live URL (`deployUrl`, `https` only). Both are null for every other project, and for projects stored before.
- **Its runs are the record.** The kind does not meet ADR-0114's release contract: nothing in the repo reports to the platform. When GitHub's signed `workflow_run` event says a run of that file completed, the control plane stores one prod deployment with the run's commit, page, start and end. No GitHub call is made.
- **Which runs count.** Only the default branch, only runs started by `push` or `workflow_dispatch`, only the project's first repo (the one releases are compared in), never a fork's code. `success` is succeeded; `failure` and `timed_out` are failed. A cancelled or skipped run records nothing, because the next run carries its commits.
- **Once per run and result.** The store looks for the same run page and status in the transaction that writes, so a redelivery or a re-run with the same result adds nothing. A re-run that turns a failure into a success adds the success.
- **No image digest.** The event names no image, so `imageDigest` is null on these records only. Reports from `deploy.yml` and `release.yml` still require one.
- **No promote or rollback.** The platform can't start a release it knows no image for. The kind is refused, and so is any single deployment without a digest: it is never skipped in favour of an older one.
- **Platform files.** An `own-workflow` project gets the files of a `none` project, and its `.andy/baseline.json` records `none`.

The kind can't be picked in settings or over MCP yet. Two later tickets add the post-deploy check with the Fix deploy ticket, then the picker.

### Rejected

- MEDI's workflow posting to `POST /deployments`: every such repo would have to change, and that report needs one image digest where MEDI ships two.
- Polling GitHub for runs: calls for something the App is already told.
- An id made from the run: deployments are listed in id order, which is start time, and a re-run starts later than the run it repeats.

### Consequences

- Good: Releases, Insights and `list_releases` work for these projects with no change to their repo.
- Bad: the record trusts the workflow's result. Whoever can change that file on the default branch can make a deploy read as succeeded (R-AI-1515).
- Bad: a lost delivery leaves its deployment out until someone redelivers it from the GitHub App's page.
- Bad: control plane code from before this can't read a project of this kind or a deployment with no digest, so rolling the API back past it breaks those projects once the kind is in use.
