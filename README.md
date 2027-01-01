# andy-intelligence

Personal control plane for agentic software development: ideas → refined tickets → agent tasks (Claude Code) under cost and quota controls → PRs → dev → one-click prod.

## How it works today

What is built on `main` now. Target design: [ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md); progress: tickets in project `AI` (milestone map: MCP `milestone_map`; decisions, blockers: [`docs/build-log.md`](docs/build-log.md)). Update it only when a component or the diagram changes.

```
 Browser UI ─┐                                   ┌─ Firestore (tickets, questions, history, runs, OAuth grants, webhook events)
             ├─▶ Cloud Run: control-plane ───────┤
 Claude (MCP)┤   API + /mcp + OAuth + SPA        ├─ Cloud Tasks queue (run-watchdog: checks each run's start and deadline)
 GitHub App ─┘   + /webhooks/github                ├─ Secret Manager (GitHub App key, webhook secret, Resend, VAPID keys)
                                                   └─ Resend (Needs-you email; off until configured)
 GitHub PRs ──▶ CI checks + review agents (GitHub Actions)
 Agent tasks ◀─▶ agent-run.yml → claude-executor.yml (GitHub Actions; dispatched by the App, call back with OIDC)
```

**Working:** tickets from idea to merged PR (board, Needs-you inbox, refine and build agent tasks, PR checks and review agents, the merge gate and merge queue), planning (brief, plan, milestones, epics and their breakdowns), releases with promote and rollback, cost and quota caps, email, weekly reviews of each project's state, and a project baseline that every managed repo gets and keeps current. Every feature, one file each: [`docs/features/`](docs/features/); all of them as one table: `pnpm features`. This paragraph names areas, not features: a new feature adds or edits its own file in `docs/features/` and leaves this section alone, so parallel PRs don't conflict here (AI-608).

**Not built yet:** releases: each project stores a deploy kind (`none` or `cloud-run`) and its environments, but nothing deploys from them; Needs you has no push notification (M7); one task at a time per ticket; the What's new digest summary is only on MCP `digest`, as the web page is gone (AI-775) until Insights' What changed (AI-784).

## Docs

| Doc                                                                      | What                                                                                                           |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| [`docs/architecture/ARCHITECTURE.md`](docs/architecture/ARCHITECTURE.md) | Design overview, milestone table, reading map — source of truth; detail in topic files beside it (ADR-0061)    |
| [`docs/architecture/adr/`](docs/architecture/adr/)                       | Architecture decisions (MADR)                                                                                  |
| [`docs/build-log.md`](docs/build-log.md)                                 | Pending decisions, blockers (history: `docs/build-log/`); the milestone map: MCP `milestone_map`, from tickets |
| [`docs/product/brief.md`](docs/product/brief.md)                         | Project brief for project `AI`: idea, users, vision, goals, architectural expectations (ADR-0053)              |
| [`docs/features/`](docs/features/)                                       | Shipped features, one file each, and how to use them                                                           |
| [`docs/security/threat-model.md`](docs/security/threat-model.md)         | Threat model; risks: `docs/security/risks/`, `pnpm risks`                                                      |
| [`docs/runbooks/`](docs/runbooks/)                                       | Manual steps (setup, secrets, apply)                                                                           |
| [`AGENTS.md`](AGENTS.md)                                                 | Rules for agents working in this repo (`CLAUDE.md` symlink)                                                    |
| [`docs/BUILD-PROMPT.md`](docs/BUILD-PROMPT.md)                           | Session prompt for the building agent                                                                          |

Docs ship with the change (ADR-0022).

## Develop

Tools: Node from `.nvmrc`; pnpm (`corepack enable`); Terraform from `.terraform-version` via [tenv](https://github.com/tofuutils/tenv) (`brew install tenv`); optional [actionlint](https://github.com/rhysd/actionlint) (`brew install actionlint`).

```sh
pnpm install
pnpm test        # vitest, all packages (`--coverage`: coverage and its floors, as CI runs it)
pnpm typecheck
pnpm lint        # eslint (strict shared preset), knip (dead code), prettier
pnpm lint:changed <files>  # lint for named files only; agent tasks' changed-file checks (AI-983)
pnpm build
pnpm ready       # all of the above checks in one run, as CI's `check` (`--body <file>`: a PR description too)
pnpm format      # prettier --write
pnpm context:check   # agent-loaded docs within their size budgets (ADR-0046)
pnpm claude-token    # this repo's Claude token: environments, App rule, repo secret removal; --rotate (AI-1282)
pnpm plan-env        # this repo's plan environments: plan-approval (you approve an infra PR's plan), TF_VAR_* secrets, App rule, repo copies removed, infra/bootstrap apply (AI-1280)
pnpm apply-env       # once: GitHub applies infra/control-plane and infra/billing from main (environments, TFVARS secrets, bootstrap apply, billing grants; AI-1360)
pnpm adr             # ADR index, from each ADR's frontmatter
pnpm features        # features table
pnpm glossary        # glossary page, from one file per term
pnpm reference       # every MCP tool and API route, from the code
pnpm test:firestore  # Firestore adapters on the emulator (Java 21+; CI runs them on adapter changes, ADR-0048)
scripts/sandbox-lab/run.sh  # build sandbox in Docker; CI runs it on executor changes (runbook agent-runs.md §9a)
node scripts/restore-rehearsal.mjs  # restores the newest Firestore backup into a temporary database, compares it with live, then deletes it (runbook ticket-core.md; AI-1514)
node scripts/coordinator/<tool>.mjs --help  # coordinator tools (runbook coordinating-sessions.md §7)
```

### Quality gates (ADR-0027)

`pnpm install` installs the git hooks ([lefthook](https://lefthook.dev), `lefthook.yml`):

| Hook       | Runs on staged files                                                                  |
| ---------- | ------------------------------------------------------------------------------------- |
| pre-commit | `prettier --check`, `eslint`, `terraform fmt -check`, actionlint (skipped if absent)  |
| pre-push   | `pnpm typecheck`, tests the push affects on a quarter of the cores (ADR-0113, AI-219) |

Claude Code runs `scripts/format-edited-file.mjs` after each Edit/Write (`.claude/settings.json`): Prettier + ESLint `--fix` on that file; unfixable lint errors go to the agent. CI runs these plus build and actionlint; job `check` waits on parallel parts (lint, typecheck, test with coverage, build) and passes only when all succeed (AI-402). Format failure on commit: `pnpm format`, re-stage. `--no-verify` is for emergencies only.

Strict lint (AI-497): `eslint.preset.js` (type-aware rules, layer boundaries, import cycles, max-lines, function limits: `docs/features/function-limits.md`) and `tsconfig.strict.json` are shared with managed projects; this repo's layers are in `eslint.config.js`. Findings older than the preset live in `eslint-suppressions.json`; a new one fails, and the ratchet fails a PR that raises a rule's suppressed count, adds a knip ignore entry or lowers a coverage floor (`docs/features/lint-ratchet.md`). Fixed one? `pnpm exec eslint <file> --prune-suppressions`. `pnpm lint` runs ESLint once per workspace package, then once for the rest (`scripts/eslint-split.mjs`, AI-609): one process over the whole repo held every package's type program and ran out of heap; extra arguments such as `--fix` go to every run. Dead code: `knip` (`knip.jsonc`, whose `ignoreIssues` is its baseline). Managed repos with `go.mod` also get a Go lint preset (`template/.golangci.yml`, run by `scripts/go-lint.mjs`: `docs/features/go-lint-preset.md`).

Security checks on PRs, the project baseline and running locally: [`docs/develop-checks.md`](docs/develop-checks.md).

Run watchdog (M1.6b: Claude Code executor: watchdog + retry): on when `PUBLIC_URL`, `WATCHDOG_QUEUE` (Cloud Tasks queue name, `projects/…/queues/run-watchdog`) and `WATCHDOG_INVOKER_EMAIL` (the `tasks-invoker` service account) are set; Terraform sets them. Off locally: no deadline check, no restart of a job GitHub never starts.

Needs-you email (AI-77): on when `RESEND_API_KEY`, `EMAIL_FROM` and `EMAIL_TO` are set (Terraform, with `email_enabled`); else off, logged once. Flushes and the daily digest (AI-558) ride the `run-watchdog` queue. Setup: [`docs/runbooks/email-notifications.md`](docs/runbooks/email-notifications.md).

Phone notifications (AI-792): on when `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` are set: [`push-notifications.md`](docs/runbooks/push-notifications.md).

Each MCP tool module (`apps/api/src/mcp/tools-*.ts`) has one sorted line in `tool-groups.ts`; each route module exports `apiRoutes` or `publicRoutes`, one sorted line in `api-routes.ts` or `public-routes.ts` (AI-145). `pnpm lint` fails when a line in these or another list in `scripts/sorted-lists.json` is out of order (AI-1210). API services are built in per-feature modules in `apps/api/src/services/`, each a function that takes what earlier phases built and returns its services; `services.ts` lists them one `.add` line each, in build order (a new phase goes right after the last phase it reads), and `services/fields.ts` has one line per `Services` field (AI-1208). Tools call the same `TicketService` as the REST API. `pnpm reference` lists every tool and route.

Package barrels (ADR-0130): `exports.gen.ts` beside the `index.ts` of `packages/domain/src`, `packages/store/src` and the `packages/contracts` folders re-exports every module file in its folder. It is generated (not committed) by `pnpm install`, `lint`, `typecheck`, `test` and `build`, or `pnpm gen:exports`. A new module is a new file; nothing shared to edit. Modules kept internal are listed in `scripts/gen-exports.mjs`.

GitHub (ADR-0043: GitHub App setup from the UI) is on when `PUBLIC_URL` is set: connect it from `/settings/github`. The App's key and webhook secret live in Secret Manager (written by the API, read at runtime); CI jobs get repo tokens from `POST /github/token` with their Actions OIDC token. Locally without `PUBLIC_URL`, repos on projects are only format-checked. Setup: [`docs/runbooks/github-app.md`](docs/runbooks/github-app.md).

Weekly model refresh (AI-477) is on when `PUBLIC_URL` and `MODEL_REFRESH_INVOKER_EMAIL` (the `model-refresh-scheduler` service account) are set (Terraform): Mondays 06:00 UTC, Cloud Scheduler job `model-refresh-weekly` calls `POST /jobs/model-refresh`, which points each Claude model alias at its family's newest model. Off locally. Setup: [`docs/runbooks/model-refresh.md`](docs/runbooks/model-refresh.md).

Agent tasks read their procedure and result schema at `PLATFORM_SHA`, the commit the image was built from (the deploy sets it; AI-729, ADR-0250). Unset locally: the executor's own commit.

Hosting cost (AI-1351, ADR-0654) is on when `BUDGET_PUSH_INVOKER_EMAIL` is set (Terraform): the billing budget's Pub/Sub push calls `POST /jobs/budget-notification`, and Insights → Spend shows "This month: $X of $20".

Agent token sync (AI-565, ADR-0212) is on when `AGENT_TOKEN_SYNC_INVOKER_EMAIL` is set (Terraform): every 30 minutes `POST /jobs/agent-token-sync` writes the Claude token in Secret Manager `claude-code-oauth-token` to each project repo's `CLAUDE_CODE_OAUTH_TOKEN` secrets. Setup: [`docs/runbooks/github-app.md`](docs/runbooks/github-app.md) §10, §11.

### Web UI (M1.3: UI: tickets + inbox; AI-26: Design source and app shell)

Design rules: [`apps/web/design.md`](apps/web/design.md). The shell (sidebar, phone bar, Cmd+K, tab titles): [`docs/features/shell-navigation.md`](docs/features/shell-navigation.md).

Every screen is a route in [`apps/web/src/router.tsx`](apps/web/src/router.tsx); its feature file in `docs/features/` gives its path and how to use it.

- API client: `openapi-fetch` typed by `apps/web/src/lib/api.gen.ts`, generated (not committed) by `pnpm typecheck` or `pnpm --filter @andy/web gen:api`.
- Tests (`apps/web/src/**/*.test.tsx`, jsdom) render the UI against the real API in-process (`createApp` + fakes), so they also exercise auth and the ticket rules.
- Browser checks (`apps/web/e2e/`, Playwright) against the API over seeded fakes: every screen in `apps/web/src/router.tsx` at 1280×800 and 390×844 (`e2e/screens.ts`), the shell, inbox, board, ticket panel and project settings also dark, plus state-specific captures. A new route with no entry in `e2e/screens.ts` fails `pnpm test`. CI job `ui-screenshots` (required) fails only on what a spec asserts about behaviour; how a screen looks never fails it (AI-464, ADR-0176). One job, 4 Playwright workers against a prebuilt app, a few minutes (AI-509, AI-554). Each push to main caches its renders by commit; a PR runs once against them (never building its base) and the Screenshot report workflow shows each screen that differs, before and after, as the PR's `before-and-after` pull request artifact, linked from one line in the description ([`docs/features/screenshot-report.md`](docs/features/screenshot-report.md)); no images are committed or read from the repo. The workers share one app server, so a check never changes the fake API: specs take `test` from `e2e/test.ts`, which fixes the clock and fails unserved writes, and wait on app state, never time (AI-402, AI-599). Retries stay 0: the weekly `E2E stress` workflow (`e2e-stress.yml`, also on demand) runs every test 5 times with 6 workers and must pass, naming any test that fails in some repeats (AI-600). It captures with reduced motion (AI-406); a PR that is docs-only or changes no file the web app depends on passes without running, naming why (path list in `scripts/review-scope.mjs`, AI-406); its Playwright image (pinned by digest in `ui-screenshots.yml`) must match the locked `@playwright/test`, or it fails first naming the fix (`scripts/playwright-image.mjs`; Dependabot bumps Playwright in its own PR).

```sh
pnpm --filter @andy/web screenshots          # local run: behaviour only, no image comparison
pnpm --filter @andy/web icons                # rebuild favicon and app icons from the mark and tokens
```

## Layout

| Path                                     | What                                                                                                                                                                                                                              |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`                               | Hono API, MCP endpoint + its OAuth server; serves the SPA                                                                                                                                                                         |
| `apps/web`                               | React + Vite + shadcn UI; design rules in `design.md`                                                                                                                                                                             |
| `packages/contracts`                     | Zod entities, ports, fakes, contract suites                                                                                                                                                                                       |
| `packages/domain`                        | Ticket and project rules: stages, DoR, Needs-you, repo registration                                                                                                                                                               |
| `packages/store`                         | Firestore client, converters, `FirestoreWorkTracker`                                                                                                                                                                              |
| `packages/github`                        | GitHub App adapter: `GitHubCodeHost`, webhook HMAC + mapping                                                                                                                                                                      |
| `infra/bootstrap`                        | One-time GCP bootstrap (state bucket, GitHub OIDC)                                                                                                                                                                                |
| `infra/control-plane`                    | Control-plane GCP resources                                                                                                                                                                                                       |
| `infra/billing`                          | Budgets (control plane + managed projects), opt-in kill switches                                                                                                                                                                  |
| `infra/dns`                              | Cloudflare records for `ai.andybernhagen.com` (local plans only)                                                                                                                                                                  |
| `infra/modules`                          | Terraform modules, managed projects: `project-env`, `-budget`, `-alerts`                                                                                                                                                          |
| `scripts`                                | Repo tooling: format hook, review gate, coordinator tools                                                                                                                                                                         |
| `platform/actions`                       | Composite actions behind every required check (baseline)                                                                                                                                                                          |
| `platform/baseline`                      | Baseline manifest, GitHub config JSON, `baseline.mjs` (the root package's `bin`: `npx -y github:albernhagen/andy-intelligence#v1.16.0`; `deploy`: guided first deploy, from no GCP project to set repo variables for `cloud-run`) |
| `platform/executor`                      | Permission profile for headless agent tasks (ADR-0051)                                                                                                                                                                            |
| `platform/procedures`                    | Agent procedures and their output schemas                                                                                                                                                                                         |
| `context-budget.json`                    | Size budgets for agent-loaded docs (`pnpm context:check`, ADR-0046)                                                                                                                                                               |
| `template`                               | Files copied into managed repos (managed, seed, starter)                                                                                                                                                                          |
| `lefthook.yml`                           | Git hooks: pre-commit lint/format, pre-push checks                                                                                                                                                                                |
| `eslint.preset.js`                       | Shared strict ESLint preset (AI-497); `eslint.config.js` adds this repo's layers                                                                                                                                                  |
| `tsconfig.strict.json`                   | Shared strict compiler flags; `tsconfig.base.json` extends it                                                                                                                                                                     |
| `eslint-suppressions.json`, `knip.jsonc` | Lint and dead-code baselines of findings older than the preset                                                                                                                                                                    |
| `coverage-gate.json`                     | Files another suite tests, left out of the changed-line coverage gate (AI-823)                                                                                                                                                    |
| `firebase.json`                          | Firestore emulator config for `pnpm test:firestore`                                                                                                                                                                               |

Runbooks for every manual step: [`docs/runbooks/`](docs/runbooks/). Deploys (`deploy.yml`), and promote or rollback (`release.yml`, `workflow_dispatch` on `main`): [`deploy-and-rollback.md`](docs/runbooks/deploy-and-rollback.md).
