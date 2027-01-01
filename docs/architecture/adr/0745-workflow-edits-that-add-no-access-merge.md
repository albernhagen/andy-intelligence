---
title: On Autopilot, a workflow edit that adds no access merges once both reviews started from main pass
status: proposed (Andy chose "Also merge edits that add no access" on 2026-12-31; accepted when he merges its PR), amended by 0773 (managed repos have these reviews too)
date: 2026-12-31
amends: 0124, 0659, 0731 (every `.github/` change was Andy's merge), 0608 (Andy alone read such a PR), 0715 (those reviews ran on every PR and decided nothing)
---

# 0745 — A workflow edit that adds no access merges without Andy

AI-1434. Every PR that changes a workflow waited for Andy. In the two weeks to December 31 he merged 25 PRs by hand that changed workflows and no other file he must merge. Nearly all edited `claude-executor.yml`, which holds the model token, so freeing only workflows that hold no secret would have saved none. Both agent reviews now run on such PRs from `main`'s code (ADR-0715).

## Decision

1. **The rule reads what an edit adds, not only what the file holds** (`packages/domain/src/gate-workflow.ts`). The control plane parses the workflow on the base branch and on the PR's commit. The PR holds when the edit adds a secret, a write permission, an environment, a trigger, an action, a machine or a container, or pastes a new `${{ }}` value into a script.
2. **Some workflows always wait:** those with a write permission, an environment or secret beyond the model token, or a job with an identity token (`id-token`). That covers deploy, release, Terraform, the reviews and Dependabot's merge.
3. **`claude-executor.yml` is the one exception to the identity token rule.** Its token jobs already treat what other jobs hand them as untrusted. Any change to a job that holds the token still waits.
4. **Both reviews started from `main` must have passed on that exact commit.** The merge check reads the control plane's own record, never a check or a comment, because a PR's workflow can write both.
5. **Autopilot only, and `Merge when green` only.** Off Autopilot, or in the other merge modes, every workflow change waits as before.
6. **Fail closed.** A new, deleted, renamed or unread workflow waits, and so does one that isn't plain YAML with keys GitHub documents.
7. **The trial ends.** `main`'s reviews run only on PRs whose own reviews get no token (`SECRETS_CHECK_PATHS`), so no push is reviewed twice. A review with findings is now a red check, still not a required one.

Tried on the 18 PRs that added no secret, permission or action by a text search: 10 would have merged without Andy, about 5 a week. The other 8 changed a job that holds an identity token.

## Options considered

- **Free only workflows that hold no secret** (the spike's rule). Safest, saves nothing.
- **Free edits to identity token jobs too.** Saves about 9 a week instead of 5. Rejected: the `publish` job's token pushes to every managed repo, a larger loss than the model token Andy was asked about.
- **Search the diff's text.** No parser needed. Rejected: YAML can spell `secrets` with an escape, and an added line doesn't show which job it is in.
- **First make `main`'s reviews the required checks and delete the old ones.** Not needed for this. Only a workflow edit can fake a required review check, and such a PR now needs the control plane's record. One review system instead of two is AI-1500.

## Consequences

- Andy no longer reads some edits to the workflow that runs every agent task. A changed script line there could leak the model token, or weaken a check in `ci.yml`, and only the two reviews would catch it: [R-AI-1434](../../security/risks/R-AI-1434.md).
- `@andy/api` gets a runtime package, `yaml` (no dependencies of its own, already in the lockfile). It hands the parser to the rule, so `@andy/domain` still needs no package.
- Managed repos: no change. They have no reviews started from `main`, so their workflow edits still wait.
- To undo: turn Autopilot off for the project, or make `judgeWorkflows` clear nothing.
