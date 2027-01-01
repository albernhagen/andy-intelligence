---
title: An own-workflow deploy is recorded only when its commit is on the default branch
status: proposed (AI-1556; accepted when its PR merges)
date: 2027-01-01
amends: 0763 (which runs count, and that recording makes no GitHub call)
---

# 0779 — An own-workflow deploy is recorded only when its commit is on the default branch

AI-1556.

## Cause

ADR-0763 records a run of a project's own deploy workflow when it is on the default branch. It decided that by comparing the event's `head_branch` with the branch's name. GitHub puts a tag's name in the same field, so a run from a tag called `main` on an unmerged commit was recorded as a production deploy.

## Decision

- Before storing the deployment, the control plane reads the default branch's tip commit and asks GitHub whether the tip contains the run's commit. It compares two commit ids, never the name, which could resolve to the tag.
- If the commit isn't on the branch, or GitHub can't say, nothing is stored and the reason is logged. Redelivering the event asks again.

### Rejected

- Looking for a tag of the same name: a tag can be deleted after its run, and the question is whether the code was merged.
- Comparing with the branch's name: one read fewer, but the name is ambiguous when such a tag exists.
- A sweep that retries missed runs: more moving parts for a rare failure that redelivery already repairs.

## Consequences

- Good: a deployment of this kind names a commit that is on the default branch.
- Bad: up to two GitHub reads per finished deploy run.
- Bad: when a read fails, the deployment is missing until someone redelivers the event.
- Bad: a deploy whose commit was removed from the branch before it was recorded (a force push) is left out.
