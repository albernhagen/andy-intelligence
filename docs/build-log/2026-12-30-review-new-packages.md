# 2026-12-30: The security review checks added packages (AI-1440)

- Andy (Dec 30): packages the repo has never used may merge without him when checks are clean, and "Security reviews should cover that and apply to all managed projects".
- The review ran on such PRs but never looked at the package: its agent has no network, and the lockfile is left out of its diff. Now a step before the agent looks each new package up on the npm registry.
- The review comment names, in a hidden marker, the added direct dependencies that were looked up. AI-1372 (hold package.json PRs only when they change what checks run) reads it, so a review made on older platform files never counts as a check of the package.
- Only pnpm lockfiles are read. Another lockfile, or a package that couldn't be looked up, is reported as not checked.
