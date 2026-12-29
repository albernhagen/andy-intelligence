---
title: Only allowlisted Terraform changes apply without approval
status: proposed (AI-1374; accepted when Andy merges its PR)
date: 2026-12-29
amends: 0658 (which plans apply by themselves)
---

# 0665 — Only allowlisted Terraform changes apply without approval

AI-1374. ADR-0658 sent a plan to approval only when it matched a deny list (destroy, replace, access). The adversarial review on PR 1249 found that a merged change adding something that runs code (`terraform_data` or `null_resource` with a provisioner, an `external` data source) took the automatic path, which runs as `tf-apply`, the project owner. An `external` data source would even run during the apply job's re-plan, before any gate.

## Decision

- **An allowlist decides the automatic path.** A root applies by itself only when every changed resource's type is in `SAFE_TYPES` (types that neither run code nor mint an identity) and the ADR-0658 rules don't already send it to approval. Its configuration, modules included, must also have no provisioner, no ephemeral resource, no module from outside this repo, and read only `SAFE_DATA` data sources. Anything else, including any type new to the allowlist, waits for Andy. Scheduler jobs, Eventarc triggers and workflows wait on purpose. A test fails when a root uses a type that is neither allowlisted nor waiting.
- **Only the Google providers load.** Each root's lock file must exist and may name only `hashicorp/google` and `hashicorp/google-beta`. A `terraform.d/` or `.terraform/` folder in the checkout stops the job, since Terraform loads provider binaries from them by itself. Init runs `-lockfile=readonly`, and before plan starts any provider, `terraform version -json` must show only those two selected. A root that needs another provider is planned and applied locally.
- **A push that changes the apply code can't vouch for itself.** When a push changes `terraform-apply.yml` or `platform/actions/terraform-apply`, or the compare can't be read, every changed root waits for approval. This catches honest mistakes only: the pushed code decides whether to honour the flag, so the real guard on the apply code is that Andy merges `.github/**` and `platform/actions/**` (CODEOWNERS, ADR-0124).

## Consequences

- This only makes the automatic path stricter, within Andy's Dec 29 choice. More plans may wait for a click: a new resource type does until it is added to the allowlist, by a PR Andy merges.
- Residual: a `workflow_dispatch` on `main` doesn't check what changed since the last apply. A change to the apply code that Andy rejected could then apply its safe roots on a later dispatch. Only repo writers can dispatch.
