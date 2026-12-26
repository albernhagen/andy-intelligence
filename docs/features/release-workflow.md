# Release workflow

`release.yml` promotes an image digest to prod or rolls an environment back to an earlier revision. It checks the inputs and that the digest or revision exists before traffic moves, runs one release at a time per environment, tags a promoted image `release-<digest hex>` so registry cleanup keeps it, and records each run as a promote or rollback Deployment.

**How it works:** `release.yml` is a GitHub workflow, started by a recorded request or by hand. It checks the inputs and that the digest or revision exists, moves traffic one release at a time per environment, and records a Deployment.

**How to use:** [promote and rollback](promote-and-rollback.md) from the Releases page or MCP start it with a recorded request; or Actions → _Release_ → Run workflow on `main`; for the control plane only `rollback` to `prod` applies. A managed `cloud-run` project gets the same file from the baseline; the control plane's is the template's, byte for byte, reading repo variables (AI-441, [deploy caller](deploy-caller.md)). Steps and checks: [`deploy-and-rollback.md`](../runbooks/deploy-and-rollback.md) §3
