# andy-intelligence — Domain model and ports

Overview and reading map: [ARCHITECTURE.md](ARCHITECTURE.md). Section numbers match the overview's headings (ADR-0061).

## 5. Domain model (Firestore documents)

All records carry `project_id` where applicable. Zod schemas in `packages/contracts` validate every read and write; tickets and their events nest under their project (`projects/{p}/tickets/{t}/events/{e}`). Ticket numbers come from a per-project counter (`counters/tickets-{p}`), in the ticket's transaction; ADR numbers from `counters/adr-{p}` (`last`, plus sessions' `holds`: AI-384). Queries need no composite index (ADR-0121); results are sorted in memory.

**Schema files (AI-1207).** One file per entity in `packages/contracts/src/entities/` (`project.ts`, `ticket.ts`, `run.ts`, `quota.ts`, ...); `index.ts` only re-exports the generated barrel (ADR-0130). A feature's Project or Run fields are a fragment in the feature's own file, spread on one line in the sorted block ending `Project` or `Run`. Files import each other directly, never through `index.ts`, with no cycle. `STEP_GROUP_OF` is sorted by key; enum options keep their order, since callers rely on it. `pnpm lint` keeps these lists sorted (AI-1210, `scripts/sorted-lists.json`).

**Maps keyed by a kind (AI-1209).** `Record<kind, …>` maps that grow with each Needs-you cause, failure cause, task step or setting (`needs-you-*.ts`, `status-line.ts`, web `run-text.ts`, `settings-labels.ts`) keep keys sorted, so two PRs adding kinds insert at different places; `map-order.test.ts` checks the exported ones. Option maps keep the order people see.

**Rollups** (cost per ticket/epic/model/provider) are **computed on read with Firestore aggregation queries** in v1.x; no denormalized counters. One exception (ADR-0183): each ticket's cost totals are stored (`StoredTicketCost`), rewritten from its agent tasks when one ends, so an epic's cost is one read per project.

| Entity | Key fields |
|---|---|
| **Project** | name, repos, GCP dev/prod project IDs, policy overrides, budget allocation, autonomy level, enabled, `autoRefine` (default on), `autoBuild` (default off, ADR-0063), `autoBuildMaxSize` (largest size auto-build starts, null: any; ADR-0249; the Tolerance's size, new projects M), `toleranceRisk` / `toleranceConfidence` (rest of the Tolerance, default low / medium; ADR-0428; gate nothing since ADR-0663), `toleranceDrop` (the weekly outcome check's last drop: week, Tolerance to restore, open row; domain-written, ADR-0567), `toleranceDropLog` (its last 26 lowerings, crossed numbers and whether restored) and `outcomeLimits` (limits changed from the starting ones by an accepted limits review; ADR-0587), `mergeMode` (unset merges nothing, ADR-0134), `autoMerge` (suggests one), `deployKind` (`none` default, `cloud-run`; ADR-0114), `environments` (`prod-only` default, `dev-and-prod`; AI-160, ADR-0050), `spendCaps` (own caps, only below global; AI-249, ADR-0129), `setupMarks` (setup steps marked done by hand, who and when; AI-381), `logoUpdatedAt` (null: the key tile shows; AI-393) |
| **ProjectLogo** | project (document ID), format (`svg` sanitized, or `png` base64), data (≤ 64 KB SVG, ≤ 128 KB PNG), updated at/by; its own collection so project reads stay small (AI-393) |
| **Milestone** | name, outcome, order, status (not reviewed/approved/parked), optional case: serves, expected return, cheapest test (ADR-0149; effort derived from its tickets, never stored), optional spec from an accepted interview (ADR-0182); ADR-0131; `MilestoneStore` |
| **Ticket** (system of record) | key (`AI-42`), title, body, acceptance criteria (the checklist; EARS for features), assumptions, type (epic/feature/chore/bug/spike, empty at capture; ADR-0058), parent, source ticket (the ticket it came from, same project, never itself; null on older documents; ADR-0559), stage, size, size reason, overrides (assignee agent/me/session or a harness key, resolved against the project's `defaultWorker`, ADR-0082; `session`: a session builds it by hand, cleared when its PR merges or it is Done, ADR-0609; tier, model pin, autonomy, target env), needs_attention (blocked on a human), DoR status, rank, blocked_by (keys, any project), archived, out_of_scope, touches (areas or path globs; ≤ 20 × 300 chars each), outcome (epics only, ≤ 300 chars: what is true when it is done; an epic's criteria are its "Done when"; ADR-0108), needs_check (epics only, default off: wait for the owner's check when its tickets are all Done; ADR-0164), refine scores (risk, confidence, product impact, architecture impact, each nullable with a reason ≤ 300 chars; AI-37, AI-1047). An epic's stage follows its tickets and is never moved by hand (ADR-0164). No stored tier: derived from size (ADR-0062) |
| **TicketEvent** | ticket, kind (comment / stage_change / field_change / run_linked / pr_linked …), actor (`user:<uid>` for a signed-in user by auth uid, never an email (AI-19); legacy `andy`, read as the owner; agent:<run> / system; label derived on read), body/diff, timestamp; the ticket's full history |
| **Question** | ticket, text (the question line), context, choices (label, consequence), recommendation (answer, reason), options, suggested_answer, assumptions, urgency, status, answer, answered_via, run (if an agent asked), timestamps; the format fields are null or empty on questions from before AI-73 |
| **Run** | ticket, step (refine/build/review/verify; `plan` only on old runs, AI-769), harness, provider, model, tier, status, started/ended, deadline, attempt + retry_of, tokens, usage (input, output, cache read and write tokens, turns, wall time; null = cost unknown), cost_usd (actual or API-equivalent estimate), quota delta (percentage points per window since the previous reading), quota snapshot, links (Action run, PR), build plan, branch (ADR-0063), executor identity (Actions `run_id`) to correlate completion signals, **outcome** (merged_clean / reworked / reverted / failed), would_auto_merge |
| **StoredTicketCost** | project, ticket, tokens in and out, paid dollars, subscription-equivalent dollars, finished tasks, tasks with unknown cost, updated at; derived from the ticket's Runs (ADR-0183); `TicketCostBuild`: when a project's records were built from past tasks, and whether that read them all |
| **QuotaReading** | provider, window (5h / weekly / daily-tasks), used_pct, resets_at, source, taken_at, confidence |
| **ConfigChange** | entity, diff, actor (andy/ui/agent/scout: the model refresh), reason, status (pending/accepted/applied/reverted/rejected), project, dedupe key, decided by/at, timestamps; project-settings writes log, revert (built, M4.11-12) |
| **Release** | project, artifact (image digest for `cloud-run`), tickets included, notes, status |
| **ReleaseNote** | merged PR's untrusted note, ticket, doc links (ADR-0121); AI-784: section and infra file links and a `drift` flag, read as What changed (product, tech); AI-1034: `codeLines`, non-test source lines per package, summed by the weekly architecture review |
| **CodeHostEvent** | delivery ID (document ID), project, repo, kind (pull_request / check_run / workflow_run), action, normalized PR / check / workflow fields, received_at; TTL 30 days (ADR-0041) |
| **NightLaunch** | epic, project, budget (agent tasks, tokens, USD), stop time (≤ 16 h away), status (planned to ended), started/ended, end reason, child ticket keys, epic branch, start sha (ADR-0049) |

Provider, Harness, Model, Tier, Policy; configuration rules; default quota policy: [`routing-and-policy.md`](routing-and-policy.md).


## 6. Ports (contracts) and adapters

Contracts live in `packages/contracts` (Zod schemas, TypeScript interfaces; OpenAPI generated). **Every port has an in-memory fake with its own tests, and every adapter has its own tests; a shared contract test suite that the fake and every adapter must pass is required from the second real adapter; the fake does not count** (ADR-0023, AI-360). CI runs suites on the fakes, and on the emulator when adapters or suites change (`firestore-suite.yml`, ADR-0048; locally `pnpm test:firestore`). A port's fake and its tests land before its first real adapter.

| Port | Domain concepts | v1.x adapters | Later |
|---|---|---|---|
| `WorkTracker` | Project, Ticket, TicketEvent (history), Question; every write appends its event atomically | **Native (Firestore)** | Markdown in repo (ADR-0032), GitHub Issues, Linear (mirror/export) |
| `CodeHost` | Repo, PullRequest, CheckRun, Merge | **GitHub App** (`@andy/github`, ADR-0041, ADR-0043) | — |
| `CodeEventLog` | CodeHostEvent (webhook deliveries, recorded once per delivery ID) | **Firestore** (ADR-0041) | Local store (ADR-0032) |
| `CodeHostConnectionStore` | CodeHostConnection (our App: IDs + private key + webhook secret; one per control plane) | **Firestore + Secret Manager** (ADR-0043) | Local store (ADR-0032) |
| `Executor` | RunRequest, RunStatus, RunResult, CompletionSignal, Artifact links | **Claude Code via Actions** (Jules, OpenCode removed: ADR-0273: Remove unused agent tools and providers) | Cloud Run Jobs, Agent SDK, Replicas |
| `RunStore` | Run (status changes conditional on the current one: a late callback can't undo an ended run) | **Firestore** (M1.6a) | Local store (ADR-0032) |
| `FileLeaseStore` | FileLeaseState (one per project: each ticket's leased paths; compare-and-set on `version`, ADR-0307) | **Firestore** (AI-847) | Local store (ADR-0032) |
| `ModelGateway` | Completion, Usage, Cost | None (OpenRouter removed: ADR-0273) | LiteLLM, direct providers |
| `ChatModel` | Chat turn, streamed text, page fetch, read tool call, Usage | **Claude API** (AI-423: streamed, web fetch on given hosts, an output tool nothing runs (AI-421, AI-432, AI-433, AI-434), read tools the caller runs between requests, at most 8 calls and 40,000 characters a turn (AI-648); behind the spend gate, ADR-0171). Shared contract suite `chatModelContract` | Other chat providers |
| `QuotaSource` (`QuotaStore` adds `save`) | QuotaReading | Claude `rate_limit_event` capture from run reports (§10.5) | Official APIs when available |
| `Notifier` | Notice, Urgency | UI (banner + Needs-you inbox); **Email** on Resend (AI-77: batched, 20 a day; `NotifyLedger`, `NotifyFlushQueue`) | Web Push (`PushSender`: AI-178), `PushSubscriptionStore` (ADR-0052), Slack |
| `Deployer` | Release, Promotion, Rollback | `release.yml` by `workflow_dispatch` (ADR-0114) | other deploy kinds |
| `Evaluator` | Suite, Case, Score, per-case result | Agent evals (M1.17: Agent evals v1, ADR-0086) | Claude Code runner (`scripts/evals/evaluator.mjs`) |
| `Telemetry` | Trace, Span, CostEvent | OTel → Cloud Trace / Cloud Logging | BigQuery sink |

Store and ledger ports (`OAuthGrantStore`, `ConfigChangeStore`, `NightLaunchStore`, `DeploymentStore`, `ProjectVersions`, `RoutingConfigStore`, `SpendLedger`, `SpendCapsStore`, with their related stores): [`ports-stores.md`](ports-stores.md).

**Rule:** freeze the `Executor` contract only after **two real adapters** work; today there is one (Claude Code). Vendor terms map to domain terms (a vendor's session is a `Run`; its activities are run events).
