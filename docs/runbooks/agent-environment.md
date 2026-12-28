# Runbook: the `agent` environment for agent tasks' Claude token

AI-106 (ADR-0096 question 1). The executor's `agent` job (`claude-executor.yml`) names the GitHub environment `agent`. An environment secret is read only by a job that names the environment and runs on a branch the environment allows. Restricted to `main`, a workflow on another branch can't read the agent tasks' token this way. Do this in this repo first, then in each managed repo.

**Safe in either order with the merge.** Until step 3, a run uses the repo secret, exactly as before:

- GitHub creates an empty `agent` environment the first time a run names it.
- An environment secret wins over a repo secret of the same name only when the environment has one.
- The caller (`agent-run.yml`) still passes the secret by name; GitHub requires that for a reusable workflow.

So agent tasks never go without a token. If neither the environment nor the repo has it, the agent job's first step, "Check the model credential", fails the run with that reason, and the ticket shows it.

## Steps (per repo, about 5 minutes)

Once the control plane holds the token (`github-app.md` §10, §11; ADR-0212), it writes the repo secret and step 3 and 5's environment secrets (and `preview-check`'s, where it exists) to every managed repo within 30 minutes; the platform's setup creates `review` for new repos. Otherwise, a managed repo: `npx -y github:albernhagen/andy-intelligence#<tag> token <owner/repo>` does steps 1 to 3 (and `onboard` runs it; `onboard-a-repo.md` §3). By hand:

| #   | Where                                             | Do                                                                                                                                                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Repo → Settings → Environments                    | Open `agent` (it exists once a run has named it), or **New environment** `agent`.                                                                                                                                                                                                                                                                                     |
| 2   | `agent` → Deployment branches and tags            | **Selected branches and tags** → add rule `main`. Leave required reviewers and wait timer off (an agent run must not wait).                                                                                                                                                                                                                                           |
| 3   | Your Mac, then `agent` → Environment secrets      | Run `claude setup-token` and add the token as `CLAUDE_CODE_OAUTH_TOKEN`. GitHub can't show the repo secret's value, so this is a new token. For pay-per-use (AI-267: M10.16), add `ANTHROPIC_API_KEY` here and to `preview-check`, never as a repo secret. `pnpm plan-env` with `$ANTHROPIC_API_KEY` exported moves an old repo secret here and deletes it (AI-1297). |
| 4   | Projects page                                     | Start one refine on a ticket. In the Actions run, the `agent` job shows environment `agent` and "Check the model credential" passes.                                                                                                                                                                                                                                  |
| 5   | Repo → Settings → Environments                    | AI-1268 (ADR-0608): open `review` (a review run creates it), or **New environment** `review`. Leave its deployment branches on **No restriction** (reviews run on PR branches) and add the same token as `CLAUDE_CODE_OAUTH_TOKEN`. Keep the repo secret until step 6.                                                                                                |
| 6   | Repo → Settings → Secrets and variables → Actions | AI-1274 (ADR-0611), once both environments list the App (`github-app.md` §14 step 6) and a refine and a PR review both pass: delete the repo secret `CLAUDE_CODE_OAUTH_TOKEN`. Managed repos: the token sync does this itself. Check: the next PR's review runs green, and a PR that changes a workflow shows no "secrets self-test" warning.                         |

**This repo: `pnpm claude-token` on your Mac does steps 1 to 3, 5 and 6 and `github-app.md` §14 step 6** (AI-1282). It does only what is missing, so it's safe after any of them were done by hand. It takes the token from `$CLAUDE_CODE_OAUTH_TOKEN`, else your macOS Keychain, else runs `claude setup-token` and asks for it hidden. It deletes the repo secret only on a run that changed nothing in `agent` or `review`, and only when both hold the token, both list the App and no workflow job on `main` reads the token with no environment; otherwise it says why it kept it: a first run ends with what to do next (exit 0), a blocking job with its name (exit 1). So: run it, let a refine and a PR review pass, run it again. Another repo: `pnpm claude-token <owner>/<name>`.

Rotating: `pnpm claude-token --rotate` runs `claude setup-token` and writes the new token to `agent`, `review`, `preview-check` (where it exists) and the repo secret while that remains. It offers to keep the new token in your Keychain; then store it for managed repos too (`github-app.md` §11).

## Private repos

On GitHub Free, a private repo can't configure environments: environment secrets and branch rules are ignored. The agent job then reads the repo secret the caller passes, as before step 3. Either upgrade to GitHub Pro (about $4 a month) and follow the steps, or keep the token as a repo secret only (R2 applies: any workflow on any branch there can read it).
