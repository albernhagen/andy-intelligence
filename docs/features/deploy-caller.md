# Deploy caller

A managed project whose `deployKind` is `cloud-run` gets `deploy.yml` and `release.yml` from the baseline, with every andy-intelligence action pinned by SHA; a `none` project gets neither (ADR-0114). `deploy.yml`: on push to `main` (or a dispatch, such as `terraform-apply.yml` shipping changed settings; bot pushes never deploy, AI-1392), check the repo variables, build the image once, push it to the first environment's registry (dev, or prod without one), safe-deploy it with the project's smoke checks (tagging it `release-<digest hex>` when that is prod, so registry cleanup keeps it), report the deployment. `release.yml`: the control plane's promote and rollback workflow (`workflow_dispatch` only), reading the same variables. A missing variable fails the run before any build or cloud call, naming it.

Repo variables, from `infra/modules/project-env` (`GCP_*` prod, `GCP_DEV_*` dev; dev's presence makes dev the first environment): `PROJECT_ID`, `REGION`, `SERVICE`, `SERVICE_URL` (output `service_url`), `WIF_PROVIDER` (`workload_identity_provider`), `DEPLOYER_SA` (`deployer_email`), `IMAGE_REPO` (`image_repository`). Plus `DEPLOY_SMOKE_CHECKS`: lines `<path> <status>[,<status>…]`, e.g. `/health 200`; optional `DEPLOY_SMOKE_CHECKS_OTHER_HOSTS` for an app whose non-public hosts answer differently. Rollback also checks `/health` for 200.

**Image scan (AI-495):** `deploy.yml` runs `image-scan` (Trivy on the built image) before the deploy job. In a managed repo it only warns until the repo variable `IMAGE_SCAN_ENFORCE` is `true`; set it once the PR `image-scan` check shows no findings (a Dockerfile seeded before AI-495 needs the starter's `apt-get upgrade` and npm/corepack/yarn removal copied in). Every build passes the UTC date as build arg `APT_REFRESH`, so the Dockerfile's `apt-get upgrade` layer re-runs once a day and the layer cache never hides Debian security fixes released since it was cached (AI-699). Break-glass: run Deploy by hand with `skip-image-scan`.

**PR previews:** `preview.yml`, same baseline and variables: [`pr-previews.md`](pr-previews.md).

**The control plane too (AI-441):** this repo's own `deploy.yml` and `release.yml` are the template files byte for byte (a test fails if they differ), with its values in repo variables ([runbook](../runbooks/deploy-and-rollback.md) §0). Every build passes `PLATFORM_SHA` (the commit, on `main` only): the control plane reads it, and a Dockerfile without that `ARG` ignores it.

**How it works:** the baseline adds `deploy.yml` and `release.yml` to a `cloud-run` project. They are GitHub workflows: `deploy.yml` runs on push to `main` and `release.yml` runs when the control plane dispatches a promote or rollback, both reading repo variables.

**How to use:** `npx -y github:albernhagen/andy-intelligence#v1.12.1 files <owner/repo> --deploy-kind cloud-run`, then set the variables ([runbook](../runbooks/project-env.md) "After")
