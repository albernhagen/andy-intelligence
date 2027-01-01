---
title: On Autopilot, a package.json change that only touches dependencies merges without Andy
status: proposed (Andy agreed on 2026-12-30; accepted when he merges its PR); amended by 0762 (a PR reviewed from main: packages from the record)
date: 2026-12-30
amends: 0329 (every package.json was on the gate's core list)
---

# 0710 — On Autopilot, a package.json change that only touches dependencies merges without Andy

AI-1372. ADR-0329 keeps every `package.json` on the gate's core list because its `scripts` and `pnpm` settings decide what the required checks and installs run. Most agent PRs that touch the file only add or update a package, and each waited for Andy.

## Decision

On Autopilot the gate (`packages/domain/src/gate-manifest.ts`) reads each changed `package.json` from the base branch and from the PR's head commit. It holds the PR for Andy when:

- any field outside `dependencies`, `devDependencies`, `optionalDependencies` and `peerDependencies` differs;
- a changed dependency value isn't a registry version range, or a `workspace:` value under the package's own name;
- the file gains a registry package that wasn't checked on this commit. Checked means that the required `scans` check (dependency review) and the required `security-review` check both succeeded, and that the security review's comment is for this commit and names the package as looked up (AI-1440);
- the file is new, deleted, renamed, or can't be read or parsed, or the PR changes more than 10 of them.

A new file always holds, even one with only dependencies: the nearest `package.json` decides how the files below it are loaded. A package the file only had as a peer counts as new when it becomes a dependency, because an optional peer may never have been installed. The Needs-you note names the field or package.

The gate runs in the control plane for every project, but the review runs from each repo's own platform files. The proof is therefore what the review wrote, not a version setting: a review from older files names no package, so that repo keeps holding new packages until it merges an update.

Off Autopilot nothing changes. CODEOWNERS paths and the other core globs still hold a cleared file. `pnpm-workspace.yaml`, `.npmrc` and `.pnpmfile.cjs` stay on the list.

## How a compromised dependency is still caught

1. **Before merge:** dependency review fails on published high and critical advisories. This ADR sets it to cover development packages too; its default is runtime packages only, and development packages are the ones CI runs. The security review gets registry facts for each new package and fails on one that looks malicious or like a look-alike. `lockfile-sources` refuses packages from outside the npm registry. The adversarial review reads the PR.
2. **At install:** pnpm 10 and later runs no install script unless the repo lists the package in `onlyBuiltDependencies`, and changing that list still waits for Andy. npm and yarn run install scripts by default. The review reads only pnpm lockfiles, so in those repos a new package given as a range waits for Andy; one given as an exact version is looked up, install scripts included, and can merge.
3. **After merge:** Dependabot alerts report an advisory published later, and the change can be reverted.

Not caught: a moderate or low advisory; a compromised new version of a package the repo already has, before its advisory is published. Lockfile-only changes already merged on Autopilot with that gap (R-AI-980).

## Options considered

- **Keep holding every `package.json`:** safest, and Andy reviews each version bump by hand. Rejected by Andy.
- **Clear new packages on green checks alone:** a managed repo on older platform files would merge packages no review looked up. Rejected.
- **Record each repo's platform version and compare:** says what the repo should run, not what ran on this commit. Rejected.

## Consequences

Two content reads per changed `package.json` and one comment read when a package is new. Comparing with the base branch's tip can hold a PR when `main` changed the scripts meanwhile; it never clears one wrongly. Risk R-AI-1372.
