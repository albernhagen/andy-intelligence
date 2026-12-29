# andy-intelligence — Components: skills (devkit) and model refresh

Overview and reading map: [ARCHITECTURE.md](ARCHITECTURE.md). Section numbers match the overview's headings (ADR-0061).

## 7. Components

### 7.3 Skills (platform plugin, versioned) — the devkit
`/discover` (Andy's session; ADR-0145), `/refine`, `/spec`, `/plan`, `/build`, `/review`, `/security-review` (per PR), `/threat-model` (system review), `/verify`, `/ship-pr` (a session's PR rules; AI-440), (later `/digest`).
Substance lives in shared procedure docs (`docs/agent/*.md`) so another agent tool could use the same knowledge; Claude skills/subagents are thin wrappers. Subagents with least-privilege tools: researcher (read-only), designer, critic (read-only), security reviewer (read-only, no shell or network), test-writer, implementer, verifier (run, no edit).

**Build runs prove their work (ADR-0040):** `/build` runs the project's lint/typecheck/test/build commands (listed in its `AGENTS.md`) and puts the results in the run summary; bug tickets commit a failing test first and don't change it afterwards; the verifier does a fresh-context final check.

**Agent evals (ADR-0040, ADR-0086; built in M1.17):** procedures and agent rules are tested like code. Each case (`platform/evals/cases/`) is an input (diff) plus deterministic checks on the review agents' structured output, run once through Claude Code by an in-repo runner. The `agent-evals` check runs the suite when `platform/procedures/**`, `AGENTS.md`, `template/AGENTS.md.template`, `.claude/**` or `platform/evals/**` change, and fails below 90% passing or on a case's input tokens +20% over baseline. Every escaped bug or reverted agent PR adds a case. Refine and build cases: later. Runbook `agent-evals.md`.

**Devkit (ADR-0032, design after M1: First end-to-end flow):** these procedures + skills are a product of their own, in a `devkit/` folder in this repo, published as a Claude Code plugin marketplace. It reaches tools through MCP and works without the control plane: standalone, tickets/questions/status are markdown files in the project repo. The control plane is one host for it.

**Deployment modes (ADR-0032):** `gcp` (this design) and, later, `local` (one process on the user's machine, their own subscription and GitHub). Rule from now on: GCP specifics (Firestore storage for runs/config/spend, Cloud Tasks, Firebase Auth + allow-list) go behind ports when first built or touched, so `local` only adds adapters.

### 7.4 Model refresh (weekly)
The weekly model check (`scout` step: OpenRouter model list, leaderboard research, pending tier changes) was removed by ADR-0273 (Remove unused agent tools and providers); it never ran. Its one live part runs on its own job: the **model refresh** (AI-477, ADR-0190). Mondays 06:00 UTC, Cloud Scheduler calls `POST /jobs/model-refresh`; each provider's model list (Anthropic `GET /v1/models`) moves the model catalog's aliases to each family's newest version. A new version takes the replaced model's price with nothing to confirm; the code catalog's list price replaces a copy, and Andy can correct one (Settings → Default models, MCP; ADR-0642). Runbook: [`model-refresh.md`](../runbooks/model-refresh.md).
