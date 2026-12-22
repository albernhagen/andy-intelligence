# Project extension files

A managed project adds its own CI jobs and git hooks in two files the platform files never write, so an update can't remove them (AI-772, ADR-0283).

**How it works:** GitHub runs `ci-project.yml` next to `ci.yml`, and the platform `lefthook.yml` pulls in `lefthook-project.yml` with `extends`. `planBaselinePr` checks both files for name clashes before the App opens a platform files PR.

**How to use:**

- **CI jobs:** `.github/workflows/ci-project.yml`, a normal workflow. GitHub runs it next to `ci.yml`. Example: a `check-go` job running `go vet` and `go test`.
- **Git hooks:** `lefthook-project.yml`, in lefthook's format (`pre-commit:` / `pre-push:` with `commands`, `scripts` or `jobs`). The platform `lefthook.yml` pulls it in with `extends`; without the file nothing changes.

Never edit `ci.yml` or `lefthook.yml` for project checks: the next platform files update rewrites them, and still delivers every change the platform makes to them.

**Names must differ:** a job, or a hook step, named like one in the platform files stops the App's platform files PR (registration or update) with an error naming each clash (for example ``job `check` reuses a platform job name``). Rename the project's one. Lefthook would otherwise let one step replace the other, and a job named like a required check could pass in its place.

**Drift:** neither file is drift; the platform files page and `check` never list them.

Code: `platform/baseline/extensions.mjs`, checked in `planBaselinePr`.
