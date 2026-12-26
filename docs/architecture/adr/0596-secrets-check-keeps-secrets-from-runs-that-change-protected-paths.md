---
title: Secrets check keeps secrets from runs whose PR changes a protected path
status: proposed (AI-1113; accepted when Andy merges its PR)
date: 2026-12-26
amends: 0096 (the `agent` environment's branch rule is no longer the only gate on a secret)
---

# 0596 — Secrets check keeps secrets from runs whose PR changes a protected path

AI-1113, first of three tickets (AI-1114 moves the secrets, AI-1115 lets build agents edit workflows). Today build agents may not edit `.github/` or `scripts/review-*.mjs` (ADR-0413) because a PR's own workflow runs with the repo's secrets: an agent-written PR that changed `security-review.yml` could send `CLAUDE_CODE_OAUTH_TOKEN` anywhere before anyone reads it. The `agent` environment's `main`-only branch rule (ADR-0096) protects the executor's token, but the review agents run on PR branches, so their token is a plain repo secret.

## Decision

- **The App is a custom deployment protection rule.** GitHub sends `deployment_protection_rule` to the App when a job names an environment that lists the App; the job waits for the answer, and only an approval lets it read that environment's secrets. The control plane answers in the webhook (`apps/api/src/github/run-gate.ts`), from a pure rule in `packages/domain/src/run-gate.ts`.
- **What it approves.** A run whose code comes from the repo itself and either:
  - runs on the default branch (`push`, `workflow_dispatch` or `schedule`) at a commit already on it, or
  - belongs to open, same-repo PRs into the default branch whose head is the run's commit, and whose changes (old names of renames too) touch no protected path.
- **Protected paths** are the default branch's CODEOWNERS globs (never the PR's copy) plus a floor of `.github/**` and `**/CODEOWNERS`, so a repo whose CODEOWNERS misses the workflows is still covered.
- **Files from the run's commit, not the PR's list.** The changed files come from a compare of the default branch with the run's head commit. The PR files API follows the PR's head, which can move while the gate reads; a compare of a fixed commit can't.
- **Only the token environments.** It approves only environments `agent` and `review`, which hold only the Claude token. Any other environment that lists the App is refused, so a rule built for review tokens never guards deploy credentials.
- **Fails closed.** A default branch with no CODEOWNERS (for PR runs), any failed read, a missing compare, a file list GitHub cut short (300 files), a fork, a moved head, more than 5 PRs, or a run on a branch with no PR is refused. A refusal fails the job; the next push starts a new run that asks again. A repo that isn't a project's gets no answer, so its job waits and then times out.
- **Never reads PR text.** Only PR numbers from the delivery, then each PR is read again from GitHub. The answer's comment holds only paths, numbers and fixed words.
- **No workflow or secret changes here.** Nothing names a gated environment until AI-1114, so this PR changes no run.

## Considered options

| Option                                                 | Cost                                                                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| **App as a deployment protection rule (chosen)**       | One webhook handler, one GitHub permission; public repos only (private needs GitHub Enterprise) |
| Required reviewers on the environment                  | Andy approves every review run by hand: the opposite of the goal                                |
| `pull_request_target` review workflows                 | Runs base-branch workflows with secrets next to PR code; the rules ban it                       |
| Keep build agents out of `.github/` and review scripts | Today's state: those tickets wait for Andy's hands (AI-1253 parks them in Ready)                |

## Consequences

- Good: once AI-1114 moves the secrets, a PR that edits a workflow or a review script can run its jobs without any secret, so build agents can be allowed to make such changes (AI-1115) and Andy still merges them (ADR-0388).
- Bad: a PR whose diff touches a protected path gets no review agent run with a token; AI-1114 has to make those reviews show as "needs Andy" rather than red. GitHub calls the feature public preview, and it works on public repos only on non-Enterprise plans: a private managed repo can't use it.
- Andy grants the App **Deployments: Read and write** and subscribes it to **Deployment protection rule** (runbook `github-app.md` §14). Until then GitHub never sends the event and nothing changes.
- Managed projects: the App answers for every project repo; AI-1114 adds the rule to each repo's environments when it sets them up.
- Risk: [R-AI-1113](../../security/risks/R-AI-1113.md). Area file: [`secrets-check.md`](../../security/secrets-check.md).
