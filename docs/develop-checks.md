# andy-intelligence — Security checks, project baseline, running locally

Moved unchanged from [README.md](../README.md) "Develop" (AI-221); one link path adjusted for this folder.

### Security checks on PRs (ADR-0025, ADR-0030)

One check per job, each a few minutes; pieces run side by side or as steps inside it (AI-554, AI-555).

| Check                | Workflow                 | Fails on                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`              | `ci.yml`                 | Lint, typecheck, tests and coverage floors, build, actionlint (workflows), Terraform fmt/validate/test                                                                                                                                                                       |
| `codeql`             | `security-scans.yml`     | Code scanning alerts, high or higher (ruleset). Both languages in one job, each its own analysis (`/language:<language>`)                                                                                                                                                    |
| `scans`              | `security-scans.yml`     | Steps: TruffleHog (verified or unverifiable secrets), dependency review (new dependency with a high/critical advisory), Trivy HIGH/CRITICAL in `infra/`, root `Dockerfile` image (Trivy HIGH/CRITICAL with a fix, minus `.github/trivyignore.yaml`; also gates `deploy.yml`) |
| `security-review`    | `security-review.yml`    | Agent finding high/critical, unless labelled `security-accepted` (docs-only PRs skip the agent)                                                                                                                                                                              |
| `adversarial-review` | `adversarial-review.yml` | Agent `blocker` with a failing scenario, unless labelled `review-accepted` (docs-only PRs skip the agent)                                                                                                                                                                    |
| `task-evals`         | control plane App        | Never, for now (AI-1146, ADR-0480): reports the eval score as neutral "(not holding this PR)". When holding is on (ADR-0470): score dropped vs main; a skip fails an agent's PR                                                                                              |

`security-review-record` and `adversarial-review-record` stay jobs of their own: they hold an OIDC token for the control plane, which must never share a job with PR code. `secret-scan.yml` is now a manual full-history TruffleHog run.

Weekly + manual: `system-security-review.yml` opens a PR updating the threat model. Action pins are commit SHAs, bumped by Dependabot.

Dependabot (ADR-0042): npm updates that are patches, or minors of packages at 1.0+ auto-merge once the required checks pass (`dependabot-auto-merge.yml`, which starts only on PRs that change an npm manifest or lockfile, AI-731); majors, 0.x minors, GitHub Actions and Terraform providers wait for Andy. Bot merges never deploy (`deploy.yml` guard). `.github/CODEOWNERS` lists only the kept paths (ADR-0124): `protect-main` requires Andy's approval or admin bypass on them, and other PRs request no review.

The steps behind these checks live in composite actions in `platform/actions/`; the workflows only set triggers, permissions and the job names the `main` ruleset requires (ADR-0038).

### Project baseline (ADR-0031, ADR-0038)

Every repo Andy manages gets the same checks, files and GitHub settings (ARCHITECTURE §8.1). Run anywhere with your `gh` login (no checkout, AI-409); never in CI. Steps: [`docs/runbooks/onboard-a-repo.md`](runbooks/onboard-a-repo.md).

```sh
npx -y github:albernhagen/andy-intelligence#v1.10.0 onboard <owner/repo>   # CLI's tag; files + settings, or PR then steps
npx -y github:albernhagen/andy-intelligence#v1.10.0 apply <owner/repo> --dry-run        # show settings drift
npx -y github:albernhagen/andy-intelligence#v1.10.0 check <owner/repo>                  # drift report; exit 1 on drift
npx -y github:albernhagen/andy-intelligence#v1.10.0 deploy                             # inside the managed repo: guided first deploy; run again to resume
```

Run locally (needs a Firebase project for sign-in):

```sh
GCP_PROJECT_ID=andy-intelligence-512400 ALLOWED_EMAILS=you@example.com \
FIREBASE_API_KEY=... FIREBASE_AUTH_DOMAIN=andy-intelligence-512400.firebaseapp.com \
pnpm --filter @andy/api dev          # :8080
pnpm --filter @andy/web dev          # :5173, proxies /api to :8080
```

Set `PUBLIC_URL` (public origin, e.g. `http://localhost:8080`) to turn on `/mcp` and its OAuth endpoints (ADR-0039: MCP OAuth facade).
