# 2026-12-29: Terraform applies move into GitHub Actions (AI-1360)

Andy asked whether this repo applies Terraform through GitHub Actions the way MEDI now does (its ADR-0124), and said that is the right approach for a project on Autopilot. It didn't: CI only planned `infra/control-plane` (ADR-0622), and Andy applied every root from his Mac.

**Andy's choice (decision card, Dec 29):** a plan applies by itself after merge unless it destroys, replaces or forgets a resource or changes access; those wait for his approval in GitHub. MEDI approves every apply instead; Andy already merges every `infra/**` PR himself, so a second click on an add-only plan adds a wait, not a check.

**What changed:** `terraform-apply.yml` and the composite action `platform/actions/terraform-apply` (ADR-0658); `tf-check` and `tf-apply` in `infra/bootstrap`; `pnpm apply-env` for the one-time setup (runbook `terraform-apply.md`). `infra/bootstrap` and `infra/dns` stay local.

**Next:** Andy runs `pnpm apply-env` once after merge; it can then run the workflow, which also applies PR 1249's `infra/billing` and `infra/control-plane` changes if that has merged. Managed projects get the same flow in a follow-up ticket (template caller plus `project-env` identities, with the guided deploy's last step connecting it).
