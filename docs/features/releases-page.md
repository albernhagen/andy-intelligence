# Releases page

A project's deployments, one column per environment (dev, then prod, or prod alone), newest first (AI-189: M6.10, ADR-0114). Each deployment leads with what shipped (AI-550): its tickets as `KEY: title` links (four, then "+N more"), or its release-note lines when no ticket is linked; below, in grey, its status, revision (or short commit), time and actor. That line opens the commit, the environment's URL, the agent task that started it, every ticket past four and its [release notes](release-notes.md), grouped by milestone epic. The deployment serving each environment (its newest succeeded one with a revision, or recorded from the project's own workflow) is marked **Live**; every other succeeded one offers **Roll back to this**, a quiet button with a confirm step. **Promote to prod** sits above the columns when the project has dev ([promote and rollback](promote-and-rollback.md), AI-199: M6.12).

**How it works:** the web app reads the project's deployments and their release notes from the API and shows one column per environment. Its Promote and Roll back buttons send release requests.

**How to use:** sidebar → **Insights** → **Releases** in a project (`/p/ai/insights/releases`, AI-775), or Cmd+K → Insights: Releases. On a phone the environments show one at a time (`dev` / `prod` tabs). MCP `list_releases` reads the same listing.

| Shows                           | When                                                                                                                                                              |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Succeeded, Failed, Deploying    | The deployment's status (`started` reads Deploying)                                                                                                               |
| Promote, Rollback               | A deployment that was not a new build                                                                                                                             |
| Live                            | The deployment serving that environment now                                                                                                                       |
| Roll back to this               | A succeeded deployment with a revision other than the live one                                                                                                    |
| Actor                           | "Andy" (a signed-in user), "an agent task" (`agent:`), "the deploy workflow"                                                                                      |
| No release lines, with why      | First deployment, same commit, behind the previous one, or unavailable                                                                                            |
| "Deploys with its own workflow" | Deploy kind `own-workflow`: prod only, no Promote or Roll back, because the platform doesn't know which image each deploy shipped ([deploy kind](deploy-kind.md)) |
| "This project doesn't deploy"   | Deploy kind `none` ([deploy kind](deploy-kind.md)); links the runbook                                                                                             |
| "No deployments to prod yet"    | A `cloud-run` environment with none; links [`project-env.md`](../runbooks/project-env.md)                                                                         |

Release-note text is PR authors' text, shown as plain text. Code: `apps/web/src/pages/ReleasesPage.tsx`, `apps/web/src/components/releases/`.
