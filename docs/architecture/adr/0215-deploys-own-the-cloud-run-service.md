---
title: Deploys own the Cloud Run service's template and traffic; Terraform writes runtime settings to a secret
status: proposed (Andy, 2026-12-06: picked "Deploys own the service"; accepted when merged)
date: 2026-12-06
amends: 0076 (who owns what: CI now owns the whole template, not only the image)
---

# 0215 — Deploys own the Cloud Run service

AI-575: Terraform applies to the control plane never move Cloud Run traffic off the deployed revision.

## Context and Problem Statement

ADR-0076 split the service: CI owned image, revision labels and traffic (`ignore_changes`); Terraform owned the rest of the template. On 2026-12-06 at 02:02 UTC an apply of `infra/control-plane` (PR 606's new env value) sent `UpdateService` with its state's template, image included, and `traffic: LATEST` (audit log, provider 8.12.0). Cloud Run made a new revision from that image and served it, moving prod off CI's revision 00788 until the 03:11 deploy. `ignore_changes` only stops Terraform planning a change; the provider still sends the whole stored object, and a plan saved before a deploy carries an older image. Any Terraform-made revision also skips the smoke test.

## Considered Options

| Option                                                    | Consequences                                                                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A. Deploys own the service; settings in a secret (chosen) | An apply can't make or route a revision. Settings ship through the smoke test. Config waits for the next deploy. |
| B. Deploys pin traffic (`--to-revisions`)                 | Small. Terraform revisions get no traffic, but a saved plan can still pin an older revision.                     |
| C. Runbook only                                           | No code; the same mistake stays one command away.                                                                |

## Decision Outcome

| Question            | Decision                                                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terraform           | Creates the service with a placeholder template, then ignores `template`, `traffic`, `client`, `client_version`. Service-level fields (ingress, `invoker_iam_disabled`) stay Terraform's.                                                                                             |
| Settings            | Secret `<service>-runtime-settings`, one version of JSON (`version: 1`): `env`, `publicEnv` (every other env value is masked in logs), `secrets` (`<secret>:<version>` refs), `serviceAccount`, `timeout`, `concurrency`, `minInstances`, `maxInstances`, `cpu`, `memory`, `cpuIdle`. |
| Deploy              | `cloud-run-safe-deploy` input `settings-secret`: reads it, masks every env value not in `publicEnv`, and deploys the candidate with them (env and secrets overwrite when present, flags for the rest). Then the usual smoke test and `--to-latest` (ADR-0076).                        |
| Settings unreadable | Warning; the candidate keeps the service's current settings. Covers a merge before Andy's apply.                                                                                                                                                                                      |
| Credentials         | Each deployer gets `secretAccessor` on its settings secret only (R-AI-575). It could already read the same values off the service.                                                                                                                                                    |
| Managed projects    | `infra/modules/project-env` (main service; no `env`, so an app's own env is left alone) and the template's `deploy.yml` and `release.yml`. Previews unchanged: they serve only their tags.                                                                                            |

### Consequences

- Good: no apply, fresh or from a stale saved plan, changes what serves. Every settings change passes a smoke test.
- Bad: a settings change goes live on the next deploy, not at apply. To ship it now, run the deploy workflow by hand. A change to a service-level field still sends the stored template: apply those with a fresh `terraform apply`, not a saved plan.
