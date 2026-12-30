# Packages a build needs

A build that needs an npm package the repo lacks gets it from the platform: the build stops, starts again by itself with the package added, and its PR waits for Andy's merge (AI-1437, ADR-0707).

**How it works:** the build agent stops and names each package, where it goes, why it is needed and, if it needs one, a new `package.json` script (such as `e2e`: `playwright test`). The control plane starts the build again once. A trusted job runs before the agent, outside the sandbox and with no credentials. It adds the packages to `package.json` and `pnpm-lock.yaml` without running any package's code, taking versions at least 7 days old from the npm registry. The agent then works with them installed and can't change what the job wrote.

**Limits:** plain npm names only, at most 5 per ticket, into a folder that already has a `package.json`, in a pnpm repo. A script never replaces an existing one. Updating installed packages stays with Dependabot.

**How to use:** nothing to start. Read the packages and their reasons at the top of the PR or under **New npm packages** on the merge card in Needs-you, then merge on GitHub. No merge mode merges it for you.

**When it can't:** the ticket goes to Needs-you with the reason (npm's own words, or the rule it broke), and nothing retries. The same happens when the second build needs still more packages. Change the ticket if the package is wrong, then **Start build task again**. Steps: [runbook](../runbooks/agent-runs.md) §8b.
