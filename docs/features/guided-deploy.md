# Guided deploy

AI-1335. One command for a managed project's first deploy: `deploy` in the baseline CLI works through a list of steps in the managed repo, runs the ones that need no person, and stops where only Andy can act. Run it again after any stop and it picks up where it left off.

## Product

- **Before any step:** it finds the repo root with git (so it runs from any folder of the repo, in a new shell), then checks that gcloud, terraform and gh are installed and signed in (gcloud's account and its application-default login, which Terraform uses; `gh auth status`). Anything missing or signed out is named, each on its own line with the login command, and it exits 1 without running a step. Outside a git repository it exits 1 saying it must run inside the managed repo.
- **Choices:** it asks once for the Google Cloud project ID and the Cloud Run region (blank takes `us-central1`), plus, in a `cloud-run` repo, the dev project, billing account and alert email, with projects and billing accounts listed from gcloud ([cloud-run steps](guided-deploy-cloud-run.md)), and saves them in `.andy/deploy-choices.json`, which git ignores. Later runs reuse them; it never reads them from exported shell variables. Edit or delete the file to change them. Only declared choices that match their shape are saved, and a value that looks like a token or key is refused, so no secret is ever written there.
- **Steps:** each step has a check (is it done?) and either an action the CLI runs or an instruction and link for Andy. A step whose check passes is skipped. An action runs, then its check must pass, or the CLI stops naming the step and what the check found, and exits 1. A person step shows the exact action and link, waits for Enter, and goes on only once its check passes (type `q` to stop; without a terminal it stops and says to run deploy again).
- **Steps today:** the cloud-run setup steps (projects, billing, APIs, state bucket, repo inputs; [guided-deploy-cloud-run.md](guided-deploy-cloud-run.md), AI-1337), the four Terraform steps, which set and check `infra/terraform.tfvars`, check the project IDs, then plan and apply only after Andy types `yes` ([guided-deploy-terraform.md](guided-deploy-terraform.md), AI-1336), then the repo variables (AI-1337). In a repo without `infra/main.tf` they count as done. A project's own steps and secrets (AI-1339) add more.

**How it works:** the CLI reads the repo root from git, checks each tool and sign-in, loads or asks for the saved choices, then walks the steps in order, checking each before and after its action. Nothing is stored outside the repo's ignored choices file.

**How to use:** inside the managed repo, `npx -y github:albernhagen/andy-intelligence#v1.10.1 deploy`. Run it again after fixing whatever it stopped on.

## Architecture

- **Code:** `platform/baseline/deploy.mjs` (`runSteps`, `preflight`, `ensureChoices`, `deployCommand`; git, tools, files and the terminal are passed in as `io`), wired as `deploy` in `platform/baseline/baseline.mjs`. Tests: `platform/baseline/deploy.test.mjs`, with fake steps and a fake `io`.
- **Choice shape:** `{ key, question, pattern, options?(io), fallback?, when?(io, root) }`: `options` lists numbered picks, `fallback` (a value or a function) fills a blank answer, `when` says whether the repo needs it.
- **Step shape:** `{ id, title, folder?, check(ctx), action?(ctx), person?: { action, link } }`. `check` returns `true` when done, else `false` or a string saying what is missing. `folder` is repo-relative (default the root); one outside the repo is refused. `ctx` holds `root`, `cwd` (the step's folder), `choices`, `io` (files and the terminal) and `run(cmd, args)`, which runs in `cwd`. An action that returns a string stops the deploy with that message (a guard). A person step shows what its check found before it waits.
- **Ignored file:** managed repos get `.andy/deploy-choices.json` in their `.gitignore` lines from the baseline; in a repo that doesn't have it yet, the CLI adds it to the clone's own `.git/info/exclude` before writing. The file is written with mode 600.
- **Sign-in checks:** `gcloud auth application-default print-access-token` runs with its output discarded, so the token never reaches the CLI.
