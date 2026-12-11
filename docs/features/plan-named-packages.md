# Plan-named packages

A build can add npm packages: the plan names them (name, runtime or dev, workspace, why), Andy approves them with the plan, and a trusted executor job outside the sandbox adds the newest version at least 7 days old with install scripts off; the manifest and lockfile change ships in the PR. A build that needs a package its plan didn't name stops, the ticket names it, and the next start writes a new plan (AI-386, ADR-0156)

**New workspaces (AI-773):** a plan may name a workspace dir that doesn't exist yet, such as `apps/web` for a ticket that scaffolds a new app. The trusted job creates the dir with a minimal `package.json` (`name` is the folder name, `private: true`), adds the packages to it, and records the dir in the artifact; the build then finds the dir with its packages installed and scaffolds the rest. The repo's `pnpm-workspace.yaml` must already have a `packages` glob matching the dir (such as `apps/*`); without one the build doesn't start, and the ticket names the dir and the glob to add. No part of the dir's path may be a symlink.

**How to use:** Approve or reject the plan's "Packages to install before the build" in the ticket's Activity (or MCP `approve_plan` / `reject_plan`); the run page lists them. Not on the local runner yet
