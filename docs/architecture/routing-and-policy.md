# andy-intelligence — Routing and policy

Moved unchanged from [domain-and-ports.md](domain-and-ports.md) (AI-221): the routing entities, configuration rules and default quota policy.

| Entity | Key fields |
|---|---|
| **Provider** | key (claude-sub, google-sub, openrouter, claude-api), billing_type (subscription / pay_per_use), credential secret ref, quota_source, reserve_pct, warn_pct, pause_pct, caps (daily/monthly USD), enabled |
| **Harness** | key (claude-code, jules, opencode, direct), runtime (actions / api / in-process), compatible providers, capabilities (agentic, skills, subagents) |
| **Model** | id, provider, price in/out, context, metadata, last_scouted |
| **Tier** | key (frontier, strong, fast, cheap), ordered **routes** of (harness, provider, model, optional effort: AI-675) |
| **Policy** | scope (global defaults / project / epic / ticket), gates, autonomy, auto-merge rules, write policy, step→tier mapping |

### Configuration rules
- **A project's own routing replaces global for it; global only supplies the defaults** for projects without their own (ADR-0175: Model routing is set per project, AI-435). Edited in project settings → Models; Settings → Models edits the defaults. Spend caps stay global ceilings ([`spend-and-caps.md`](spend-and-caps.md)).
- **Inline or agent per step** (ADR-0207, AI-531): routing's `modes` sets each step Andy starts in the web app (brief, plan, ideate, refine, epic breakdown: AI-527; Chat with Andy Intelligence: AI-644, ADR-0234) to `inline` (one chat turn) or `agent` (its agent task); inline by default. `chatRouteFor` reads `agent` as chat off, so the step's task fallback runs. Inline, `chatRouteFor` walks the step tier's routes in order and keeps those whose provider has a chat adapter (`claude-sub` with its chat switch, `claude-api`, `openrouter` on a catalog-priced model) and is on; the first runs the turn, the next is its fallback (AI-650, ADR-0234). Build, fix, review, verify, sync and auto-refine are always agents.
- **Always-on providers:** project AI keeps `claude-api` on (`ALWAYS_ON_PROVIDERS`, `packages/domain/src/route-resolver.ts`); a save turning it off is refused.
- **Compatibility enforced on save:** `claude-code` ↔ `claude-sub` or `claude-api` (AI-260) + Claude models; `jules` ↔ `google-sub`; `opencode` / `direct` ↔ `openrouter` + any model. An effort level (low to max) only on `claude-code`, and only at a level the model takes ([`route-effort.md`](../features/route-effort.md)). Rule: `routeProblem` in `packages/domain/src/routing-rules.ts` (AI-231, AI-675).
- **Override precedence:** ticket → epic (not `executor`) → project → global; the names are under Layers below.
- Every change is a ConfigChange (audited, revertable). Agent/scout proposals are `pending` until Andy approves.

### Layers (terminology)
Who sets a ticket's worker, tier and route; first match wins (`packages/domain/src/overrides.ts`). The ticket panel, Settings → Models, project settings and MCP `status` use these names (AI-282: M9).

| Layer | What it is |
|---|---|
| Ticket override | Set on the ticket itself. |
| Epic override | Set on its epic; the tickets under it inherit. A milestone is an epic titled `M<N>: …`. |
| Project default | The project's default worker and its own routing config, which replaces global's. |
| Global | Andy's default routing, for projects without their own. Each size's tier (`sizeTiers`, default S → fast, M/L → strong; ADR-0232) is part of the config, so a project's own map counts at the project layer. |

### Default global quota policy
```
claude-sub:  reserve 20% (5h and weekly windows) → warn at 70%, pause dispatch at 80%
google-sub:  reserve 20% of daily Jules tasks     → warn at 70%, pause at 80%
openrouter:  hard daily/monthly USD caps (also enforced on the OpenRouter key itself)
claude-api:  off by default; the same USD caps, a per-task budget, and the Console workspace limit (AI-260)
```
Missing or stale quota reading ⇒ treat as **unknown**: warn in UI, prefer next route, never assume headroom.
Dispatch walks a tier's routes in order (`chooseRoute`, AI-261: M10.14): it skips a subscription at its pause level and a paid route the spend gate would refuse, and keeps each skip and why on the run (`routeSkips`). An unknown reading runs only if no other route has room and no route before it hit its reserve. Nothing left: dispatch idles with `quota_reserve` or `spend_cap`. A start by hand takes the first usable route.

Paid spend (ledger, caps, fail-closed rules): [`spend-and-caps.md`](spend-and-caps.md) (ADR-0129).
