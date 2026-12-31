# andy-intelligence — Documentation

Overview and reading map: [ARCHITECTURE.md](ARCHITECTURE.md). Section numbers match the overview's headings (ADR-0061).

## 14. Documentation

Docs are part of the change, not a follow-up. Every ticket's PR updates the docs its change affects; the reviewer (Andy, or the review gate for managed projects) treats a stale doc like a failing test.

**Style:** short, plain, and readable cold — by someone with no chat history. Lead with the point. Prefer tables and lists to prose. Define a term or ID where it's used. Cut anything that doesn't change what the reader does.

| Doc | Owns | Update when |
|---|---|---|
| `context-budget.json` | Agent-doc budgets; PRs judged on their change, ≤ half the room (ADR-0138) | A budgeted doc is added; never raise a number without Andy |
| `docs/features/` | Catalog of shipped features, one file each, and how to use them (`pnpm features` prints the table; AI-141) | A feature is added or changed |
| `README.md` | What the repo is; **How it works today** (a stable summary by area and the diagram, linking to `docs/features/`; no per-feature list, AI-608); how to develop/run/test, layout table, links to the docs below | Commands, env vars, packages/apps, or layout change; a component is added or removed |
| `docs/architecture/ARCHITECTURE.md` | Overview of the target design: goals, principles, system diagram, one summary per numbered section, technology, milestone table, open questions, reading map (ADR-0061) | Design intent, a component list or the milestone table changes. No revision counter: `git log` is its history (ADR-0046). |
| `docs/architecture/<topic>.md` | Detail per topic, numbered like the overview (ADR-0061): `workflow`, `domain-and-ports`, `api-and-mcp`, `executors`, `skills-and-scout`, `ui`, `context-sources`, `template-and-baseline`, `security`, `observability-and-cost`, `milestones` (milestone plan), `glossary/` (terms, one file each), `documentation` (this doc) | The design, scope, or plan in that topic changes. Never let it describe something the code contradicts. |
| `docs/architecture/history/` | As-built notes and merged-ticket plans moved out of topic files (unbudgeted, ADR-0061) | A finished ticket's notes would crowd the rules |
| `docs/architecture/adr/NNNN-*.md` | Why a decision was made (MADR) | Only a decision on a trust boundary, the data model or who merges (below, ADR-0148). ADR bodies are immutable; to change a decision write a new ADR and update the old one's `status` (`superseded by` / `amended by`). |
| `docs/architecture/adr/` | One file per ADR; frontmatter `title` and `status` feed the index `pnpm adr` prints (ADR-0046, ADR-0104) | With every new ADR or status change (a test checks) |
| `docs/build-log.md` | Decisions pending, blockers (≤ 1 page, ADR-0046); milestone map: MCP `milestone_map`; status is in tickets in project `AI` (ADR-0047 phase 1) | When a decision or blocker changes. What happened goes in a new file per entry, `docs/build-log/YYYY-MM-DD-<slug>.md` (never append to a shared file). |
| `docs/runbooks/*.md` | Steps Andy runs by hand (setup, secrets, apply, release) | Any manual step is added, changed, or removed |
| `docs/security/threat-model.md`, `risks/<ID>.md` | Assets, mitigations, area index; one file per risk (`pnpm risks`) | A risk changes; after each system security review |
| `docs/security/<area>.md` | Trust boundaries, entry points and credentials for one area, one file each (no index: `threat-model.md` says every file here is an area) | A trust boundary, entry point, credential, or IAM grant in that area is added or changed (never by the system review); a new feature's entry points get a new area file, not rows in a shared one |
| `docs/BUILD-PROMPT.md` | How a building agent behaves | Operating rules change |
| `AGENTS.md` (`CLAUDE.md` → symlink) | Short, always-loaded rules for agents working in the repo; nested `AGENTS.md` in `infra/`, `.github/`, `packages/contracts/` load only when working there (ADR-0046) | Rules or doc map change |
| §8.1 Project baseline inventory | Every guardrail and how managed projects get it | A quality, security, cost or scaling guardrail is added or changed |
| Package/app `README.md` | Only when a package has setup or usage the root README can't cover in a line | That package's usage changes |

**No shared lists (AI-608):** a list most PRs append to conflicts on nearly every sync (Nov 23 to Dec 6: 76 of 228 merged PRs hit a conflict; `README.md` alone 37 merges, most in its feature summary). So a new entry is a new file, and any index is printed on demand, never committed:

| Entry | File | Index |
|---|---|---|
| Feature | `docs/features/<name>.md` | `pnpm features` |
| ADR | `docs/architecture/adr/NNNN-*.md` | `pnpm adr` |
| Glossary term | `docs/architecture/glossary/<section>/<term>.md` (managed repos: `docs/glossary/`, AI-728) | `pnpm glossary` |
| Risk | `docs/security/risks/<ID>.md` | `pnpm risks` |
| Security area | `docs/security/<area>.md` | `ls docs/security/` |
| Build-log entry | `docs/build-log/YYYY-MM-DD-<slug>.md` | `ls docs/build-log/` |

`README.md` "How it works today" names areas, not features; the web route table lives in each screen's feature file (`apps/web/src/router.tsx` is the full list).

**When an ADR is required (ADR-0148):**

| Decision | Record it in |
|---|---|
| A trust boundary: a credential, entry point, sandbox, IAM grant, or what untrusted input can reach | A new ADR (and `docs/security/`) |
| The data model: an entity, a stored field, a collection, a schema version | A new ADR |
| Who merges: the gate, merge modes, review verdicts, who may merge what | A new ADR |
| Any other build choice: code structure, a library, a script, a check, a cap's number, a doc layout | The PR description (and the topic file if the design changes); no ADR |

Changing an existing ADR's decision still takes a new ADR, whatever its kind.

Managed projects get the same rule through the template (§8): `docs/features/`, one file per feature (a shared `docs/features.md` list is split by catch-up `one-file-per-entry-docs`), `docs/security/<area>.md` per area and `docs/security/risks/<ID>.md` per risk, ADRs for decisions. The shared `docs/architecture/overview.md` and `docs/security/threat-model.md` change only when the overall picture does (AI-1461; existing projects adopt it by catch-up `agent-rules-own-doc-files`). A project that hasn't split those files keeps its old rows there and writes new entries as their own files.

The claude.ai Project holds reference copies of `ARCHITECTURE.md` (with the topic files planning needs) and `BUILD-PROMPT.md` for planning conversations. **The repo is canonical**; refresh the Project copies when `docs/architecture/` changes on `main`.
