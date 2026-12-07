# andy-intelligence

Personal control plane for agentic software development: ideas → refined tickets → agent tasks (Claude Code, Jules, OpenCode) under cost and quota controls → PRs → dev → one-click prod.

## How it works today

What is built on `main` now. Target design: [ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md); progress: tickets in project `AI` (milestone map: MCP `milestone_map`; decisions, blockers: [`docs/build-log.md`](docs/build-log.md)). Update it in the same PR as the change.

```
 Browser UI ─┐                                   ┌─ Firestore (tickets, questions, history, runs, OAuth grants, webhook events)
             ├─▶ Cloud Run: control-plane ───────┤
 Claude (MCP)┤   API + /mcp + OAuth + SPA        ├─ Cloud Tasks queue (run-watchdog: one check per run at its deadline)
 GitHub App ─┘   + /webhooks/github                ├─ Secret Manager (GitHub App key, webhook secret, Resend key)
                                                   └─ Resend (Needs-you email; off until configured)
 GitHub PRs ──▶ CI checks + review agents (GitHub Actions)
 Agent tasks ◀─▶ agent-run.yml → claude-executor.yml (GitHub Actions; dispatched by the App, call back with OIDC)
```

**Working** (full list: [`docs/how-it-works.md`](docs/how-it-works.md)): a board (in-review cards say what each PR waits on) and Needs-you inbox, the Claude connector (MCP), Refine and Build agent tasks on GitHub Actions or a local runner (a build gets the packages its approved plan names, added outside the sandbox), PR checks and review agents, a fix task when a required check fails on an agent PR (at most 2 per PR), the merge gate, MCP `merge_pr` for coordinator sessions and Andy's Merge button (Needs-you, ticket panel) through a merge queue per repo (under `all-clean` every clean PR joins it on its own) that merges a clean PR without the latest `main` and syncs only one that conflicts (held while `main` is red), dispatch under quota and spend caps, product discovery before the brief (`/discover`), one command for every local check and a skill for the PR rules (`pnpm ready`, `/ship-pr`), a setup path that walks a new managed repo through every onboarding step (your steps as cards, the system's as live progress lines; the App applies its settings and `agent` environment when its baseline PR merges), a What's next card per project (MCP `next_actions`), a workflow strip on every milestone, epic and ticket (steps, who acts next, what runs now, open questions; MCP `roadmap`, `status`), epics and the roadmap (a page and a case per milestone; an agent drafts an epic's tickets for Andy's approval on its panel, into Ideas or Up next; a project switch builds one milestone at a time, in order; an agent reviews each finished milestone's architecture, security and product, plus a weekly architecture review of every project; the `epic` merge mode merges child tickets into the epic's branch), digest, What's new, releases (a page and MCP) with promote and rollback, a verify agent task after each deploy that moves Verifying tickets (a failed one gets up to two fix builds before it asks Andy), dashboards, a Reviews page (each project's latest architecture, security, design and product review, its findings and age; a grid across projects), project logos, Needs-you email, a daily digest email of everything waiting on Andy (Settings → Email) and each repo's baseline version and drift with an update PR from the App, and per-item baseline config: follow, off or keep local with a reason (project settings → Baseline). Each feature: [`docs/features/`](docs/features/). New detail goes in `docs/how-it-works.md`, so this section stays one screen.

**Not built yet:** releases: each project stores a deploy kind (`none` or `cloud-run`) and its environments, but nothing deploys from them; Needs you has no push notification (M7); one task at a time per ticket; the What's new digest is only on its page (the daily email lists what waits on Andy, not that summary).

## Docs

| Doc                                                                      | What                                                                                                           |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| [`docs/architecture/ARCHITECTURE.md`](docs/architecture/ARCHITECTURE.md) | Design overview, milestone table, reading map — source of truth; detail in topic files beside it (ADR-0061)    |
| [`docs/architecture/adr/`](docs/architecture/adr/)                       | Architecture decisions (MADR)                                                                                  |
| [`docs/build-log.md`](docs/build-log.md)                                 | Pending decisions, blockers (history: `docs/build-log/`); the milestone map: MCP `milestone_map`, from tickets |
| [`docs/product/brief.md`](docs/product/brief.md)                         | Project brief for project `AI`: idea, users, vision, goals, architectural expectations (ADR-0053)              |
| [`docs/features/`](docs/features/)                                       | Shipped features, one file each, and how to use them                                                           |
| [`docs/how-it-works.md`](docs/how-it-works.md)                           | What is built today, the full list (the summary above stays one screen)                                        |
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
pnpm build
pnpm ready       # all of the above checks in one run, as CI's `check` (`--body <file>`: a PR description too)
pnpm format      # prettier --write
pnpm context:check   # agent-loaded docs within their size budgets (ADR-0046)
pnpm adr             # ADR index, from each ADR's frontmatter
pnpm features        # features table
pnpm reference       # every MCP tool and API route, from the code
pnpm test:firestore  # Firestore adapters on the emulator (Java 21+; CI runs them on adapter changes, ADR-0048)
node apps/local-runner/dist/main.js login|start|check-settings  # local runner (macOS, after pnpm build)
scripts/sandbox-lab/run.sh  # build sandbox in Docker; CI runs it on executor changes (runbook agent-runs.md §9a)
node scripts/coordinator/<tool>.mjs --help  # coordinator tools (runbook coordinating-sessions.md §7)
```

### Quality gates (ADR-0027)

`pnpm install` installs the git hooks ([lefthook](https://lefthook.dev), `lefthook.yml`):

| Hook       | Runs on staged files                                                                  |
| ---------- | ------------------------------------------------------------------------------------- |
| pre-commit | `prettier --check`, `eslint`, `terraform fmt -check`, actionlint (skipped if absent)  |
| pre-push   | `pnpm typecheck`, tests the push affects on a quarter of the cores (ADR-0113, AI-219) |

Claude Code runs `scripts/format-edited-file.mjs` after each Edit/Write (`.claude/settings.json`): Prettier + ESLint `--fix` on that file; unfixable lint errors go to the agent. CI runs these plus build and actionlint; job `check` waits on parallel parts (lint, typecheck, test with coverage, build) and passes only when all succeed (AI-402). Format failure on commit: `pnpm format`, re-stage. `--no-verify` is for emergencies only.

Strict lint (AI-497): `eslint.preset.js` (type-aware rules, layer boundaries, import cycles, max-lines) and `tsconfig.strict.json` are shared with managed projects; this repo's layers are in `eslint.config.js`. Findings older than the preset live in `eslint-suppressions.json`; a new one fails. Fixed one? `pnpm exec eslint <file> --prune-suppressions`. `pnpm lint` runs ESLint once per workspace package, then once for the rest (`scripts/eslint-split.mjs`, AI-609): one process over the whole repo held every package's type program and ran out of heap; extra arguments such as `--fix` go to every run. Managed repos get the script with the baseline (AI-610). Dead code: `knip` (`knip.jsonc`, whose `ignoreIssues` is its baseline).

Security checks on PRs, the project baseline and running locally: [`docs/develop-checks.md`](docs/develop-checks.md).

Run watchdog (M1.6b: Claude Code executor: watchdog + retry): on when `PUBLIC_URL`, `WATCHDOG_QUEUE` (Cloud Tasks queue name, `projects/…/queues/run-watchdog`) and `WATCHDOG_INVOKER_EMAIL` (the `tasks-invoker` service account) are set; Terraform sets them. Off locally: no deadline check.

Needs-you email (AI-77): on when `RESEND_API_KEY`, `EMAIL_FROM` and `EMAIL_TO` are set (Terraform, with `email_enabled`); else off, logged once. Flushes and the daily digest (AI-558) ride the `run-watchdog` queue. Setup: [`docs/runbooks/email-notifications.md`](docs/runbooks/email-notifications.md).

Each MCP tool module (`apps/api/src/mcp/tools-*.ts`) has one sorted line in `tool-groups.ts`; each route module exports `apiRoutes` or `publicRoutes`, one sorted line in `api-routes.ts` or `public-routes.ts` (AI-145). Tools call the same `TicketService` as the REST API. `pnpm reference` lists every tool and route.

Package barrels (ADR-0130): `exports.gen.ts` beside the `index.ts` of `packages/domain/src`, `packages/store/src` and the `packages/contracts` folders re-exports every module file in its folder. It is generated (not committed) by `pnpm install`, `lint`, `typecheck`, `test` and `build`, or `pnpm gen:exports`. A new module is a new file; nothing shared to edit. Modules kept internal are listed in `scripts/gen-exports.mjs`.

GitHub (ADR-0043: GitHub App setup from the UI) is on when `PUBLIC_URL` is set: connect it from `/settings/github`. The App's key and webhook secret live in Secret Manager (written by the API, read at runtime); CI jobs get repo tokens from `POST /github/token` with their Actions OIDC token. Locally without `PUBLIC_URL`, repos on projects are only format-checked. Setup: [`docs/runbooks/github-app.md`](docs/runbooks/github-app.md).

Chat on the Claude subscription (AI-461, ADR-0185) is on when `CLAUDE_BIN` names the Claude Code binary (the image sets `/opt/claude/claude`), the secret `claude-subscription-token` has a version and a project's routing sets the switch; locally it is off. Setup: [`docs/runbooks/claude-chat.md`](docs/runbooks/claude-chat.md).

Agent token sync (AI-565, ADR-0212) is on when `AGENT_TOKEN_SYNC_INVOKER_EMAIL` is set (Terraform): every 30 minutes `POST /jobs/agent-token-sync` writes the Claude token in Secret Manager `claude-code-oauth-token` to each project repo's `CLAUDE_CODE_OAUTH_TOKEN` secrets. Setup: [`docs/runbooks/github-app.md`](docs/runbooks/github-app.md) §10, §11.

### Web UI (M1.3: UI: tickets + inbox; AI-26: Design source and app shell)

Design rules: [`apps/web/design.md`](apps/web/design.md). One shell on every screen (AI-370): on desktop a left sidebar with the project picker (the scope, remembered), Inbox, Board, Roadmap, Work, Dashboards, What's new (in a project), the projects with their Needs-you counts, the quota, "Search and commands" (Cmd+K: tickets and commands) and a Settings menu (project settings, GitHub, Local runners, Models, Email, theme, Sign out); on a phone a header and a bottom bar. The tab title names the page and scope, led by the Needs-you count ("[3] Inbox · medi", AI-553).

| Route                                         | Screen                                                                                                                                                                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                                           | Opens the inbox in the last-picked scope                                                                                                                                     |
| `/p/:projectId/inbox`, `/all/inbox`           | Needs you: tickets listed beside the picked one's questions (one at a time on a phone); keyed, one-click answers; a toast confirms each                                      |
| `/all/board`                                  | Asks for a project                                                                                                                                                           |
| `/p/:projectId/dashboards`, `/all/dashboards` | Dashboards: weekly delivery and cost charts                                                                                                                                  |
| `/p/:projectId/settings`                      | Project settings (sidebar Settings group): sections by hash, every option with what it does; MCP `get_project_settings` reads them                                           |
| `/projects`, `/projects/new`                  | Open the current project's settings; add a project (picker → Add project: pick a repo the App sees, name and key fill in), which opens its setup path                        |
| `/p/:projectId/setup`                         | A new project's setup: every onboarding step (commands, live checks, Mark done), model routing (saves itself, AI-541), brief, plan, approve, proving refine, builds (AI-381) |
| `/p/:projectId/brief`                         | The project brief from the default branch; edit it with the setup step's caps, saved as a PR on the project's repo (AI-484)                                                  |
| `/settings/github`                            | Connect the GitHub App, install link, installed repos                                                                                                                        |
| `/p/:projectId`                               | Board: lanes with status on cards, quick add, drag to reorder or move                                                                                                        |
| `/p/:projectId/t/:ticketRef`                  | Ticket detail (ref = key, e.g. `AI-2`; every key the UI shows links here, AI-475): edit, Definition of Ready, moves, agent tasks, questions, history                         |

- API client: `openapi-fetch` typed by `apps/web/src/lib/api.gen.ts`, generated (not committed) by `pnpm typecheck` or `pnpm --filter @andy/web gen:api`.
- Tests (`apps/web/src/**/*.test.tsx`, jsdom) render the UI against the real API in-process (`createApp` + fakes), so they also exercise auth and the ticket rules.
- Browser checks (`apps/web/e2e/`, Playwright) against the API over seeded fakes: every screen in `apps/web/src/router.tsx` at 1280×800 and 390×844 (`e2e/screens.ts`), the shell, inbox, board, ticket panel and project settings also dark, plus state-specific captures. A new route with no entry in `e2e/screens.ts` fails `pnpm test`. CI job `ui-screenshots` (required) fails only on what a spec asserts about behaviour; how a screen looks never fails it (AI-464, ADR-0176). One job, 4 Playwright workers against a prebuilt app, a few minutes (AI-509, AI-554). Each push to main caches its renders by commit; a PR runs once against them (never building its base) and the Screenshot report workflow shows each screen that differs, before and after, in the PR description ([`docs/features/screenshot-report.md`](docs/features/screenshot-report.md)); no images are committed or read from the repo. The workers share one app server, so a check never changes the fake API: specs take `test` from `e2e/test.ts`, which fixes the clock and fails unserved writes, and wait on app state, never time (AI-402, AI-599). Retries stay 0: the weekly `E2E stress` workflow (`e2e-stress.yml`, also on demand) runs every test 5 times with 6 workers and must pass, naming any test that fails in some repeats (AI-600). It captures with reduced motion (AI-406); a PR that is docs-only or changes no file the web app depends on passes without running, naming why (path list in `scripts/review-scope.mjs`, AI-406); its Playwright image (pinned by digest in `ui-screenshots.yml`) must match the locked `@playwright/test`, or it fails first naming the fix (`scripts/playwright-image.mjs`; Dependabot bumps Playwright in its own PR).

```sh
pnpm --filter @andy/web screenshots          # local run: behaviour only, no image comparison
pnpm --filter @andy/web icons                # rebuild favicon and app icons from the mark and tokens
```

## Layout

| Path                                     | What                                                                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`                               | Hono API, MCP endpoint + its OAuth server; serves the SPA                                                                              |
| `apps/web`                               | React + Vite + shadcn UI; design rules in `design.md`                                                                                  |
| `apps/local-runner`                      | Local runner CLI: claims agent tasks, runs them on Andy's Mac                                                                          |
| `packages/contracts`                     | Zod entities, ports, fakes, contract suites                                                                                            |
| `packages/domain`                        | Ticket and project rules: stages, DoR, Needs-you, repo registration                                                                    |
| `packages/store`                         | Firestore client, converters, `FirestoreWorkTracker`                                                                                   |
| `packages/github`                        | GitHub App adapter: `GitHubCodeHost`, webhook HMAC + mapping                                                                           |
| `infra/bootstrap`                        | One-time GCP bootstrap (state bucket, GitHub OIDC)                                                                                     |
| `infra/control-plane`                    | Control-plane GCP resources                                                                                                            |
| `infra/billing`                          | Budgets (control plane + managed projects), opt-in kill switches                                                                       |
| `infra/dns`                              | Cloudflare records for `ai.andybernhagen.com` (local plans only)                                                                       |
| `infra/modules`                          | Terraform modules, managed projects: `project-env`, `-budget`, `-alerts`                                                               |
| `scripts`                                | Repo tooling: format hook, review gate, coordinator tools                                                                              |
| `platform/actions`                       | Composite actions behind every required check (baseline)                                                                               |
| `platform/baseline`                      | Baseline manifest, GitHub config JSON, `baseline.mjs` (the root package's `bin`: `npx -y github:albernhagen/andy-intelligence#v1.3.0`) |
| `platform/executor`                      | Permission profile for headless agent tasks (ADR-0051)                                                                                 |
| `platform/procedures`                    | Agent procedures and their output schemas                                                                                              |
| `context-budget.json`                    | Size budgets for agent-loaded docs (`pnpm context:check`, ADR-0046)                                                                    |
| `template`                               | Files copied into managed repos (managed, seed, starter)                                                                               |
| `lefthook.yml`                           | Git hooks: pre-commit lint/format, pre-push checks                                                                                     |
| `eslint.preset.js`                       | Shared strict ESLint preset (AI-497); `eslint.config.js` adds this repo's layers                                                       |
| `tsconfig.strict.json`                   | Shared strict compiler flags; `tsconfig.base.json` extends it                                                                          |
| `eslint-suppressions.json`, `knip.jsonc` | Lint and dead-code baselines of findings older than the preset                                                                         |
| `firebase.json`                          | Firestore emulator config for `pnpm test:firestore`                                                                                    |

Runbooks for every manual step: [`docs/runbooks/`](docs/runbooks/). Deploys (`deploy.yml`), and promote or rollback (`release.yml`, `workflow_dispatch` on `main`): [`deploy-and-rollback.md`](docs/runbooks/deploy-and-rollback.md).
