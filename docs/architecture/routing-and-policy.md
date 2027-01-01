# andy-intelligence — Routing and policy

Moved unchanged from [domain-and-ports.md](domain-and-ports.md) (AI-221): the routing entities, configuration rules and default quota policy.

| Entity | Key fields |
|---|---|
| **Provider** | key (claude-sub, claude-api; ADR-0273: Remove unused agent tools and providers dropped google-sub and openrouter), billing_type (subscription / pay_per_use), credential secret ref, quota_source, reserve_pct, warn_pct, pause_pct, caps (daily/monthly USD), enabled |
| **Harness** | key (claude-code, direct), runtime (actions / in-process), compatible providers, capabilities (agentic, skills, subagents). Every tier route runs on `claude-code` (`TIER_HARNESS`); `direct` is only a chat turn's harness (one Claude API call, no tools) |
| **Model** | id, provider, price in/out, context, metadata, last_scouted |
| **Tier** | key (frontier, strong, fast, cheap), ordered **routes** of (harness, provider, model, optional effort: AI-675) |
| **Policy** | scope (global defaults / project / epic / ticket), gates, autonomy, auto-merge rules, write policy, step group→tier mapping (ADR-0289) |

### Configuration rules
- **A project's own routing replaces global for it; global only supplies the defaults** for projects without their own (ADR-0175: Model routing is set per project, AI-435). Edited in project settings → Models; Settings → Default models edits the defaults. Spend caps stay global ceilings ([`spend-and-caps.md`](spend-and-caps.md)).
- **One tier per step group** (ADR-0289, AI-777): routing's `groups` sets the tier of chat (default strong), planning (strong), building (by size), reviewing (strong) and weekly reviews (frontier; ADR-0384, AI-1046: the weekly architecture, design, product and system security reviews, the merged PR audit (AI-1068) and their summary; the security review's workflow asks `GET /github/system-review-model` for it); every step runs on its group's tier (`stepTierOf`, `STEP_GROUP_OF` in `packages/contracts/src/entities/routing.ts`). A stored per-step `steps` map upgrades on read: each group takes its steps' most common tier. A step Andy starts in the web app always runs as one direct turn when chat is on (the inline-or-agent choice, ADR-0207, is gone; stored `modes` are dropped).
- **A PR's first fix task runs on the fast tier** (AI-1507, ADR-0764), and a later one on the tier its build task ran on (`asFixTicket`, `packages/domain/src/builds.ts`). It only replaces the by-size tier: a Building group set to one tier and a ticket's or epic's model pin still win; a tier pin doesn't. A first fix the fast model couldn't make is tried once more on the build's tier when that is stronger, inside the PR's cap. A fix after a stopped update from main starts on the build's tier.
- **Always-on providers:** project AI keeps `claude-api` on (`ALWAYS_ON_PROVIDERS`, `packages/domain/src/route-resolver.ts`); a save turning it off is refused.
- **Compatibility enforced on save:** a tier route is `claude-code` on `claude-sub` or `claude-api` (AI-260) with a Claude model. An effort level (low to max) only on `claude-code`, and only at a level the model takes ([`route-effort.md`](../features/route-effort.md)). Rule: `routeProblem` in `packages/domain/src/routing-rules.ts` (AI-231, AI-675).
- **Override precedence:** ticket → epic (not `executor`) → project → global; the names are under Layers below.
- Every change is a ConfigChange (audited, revertable). Agent proposals are `pending` until Andy approves.
- **Removed entries load, never save** (ADR-0273): a stored config naming google-sub, openrouter, a jules, opencode or direct tier route, step `scout`, `dailyTaskLimit` or a `chat` switch still loads with those entries dropped; a tier left empty falls back to its default Claude route. A save naming them is refused.

### Layers (terminology)
Who sets a ticket's worker, tier and route; first match wins (`packages/domain/src/overrides.ts`). The ticket panel, Settings → Default models, project settings and MCP `status` use these names (AI-282: M9).

| Layer | What it is |
|---|---|
| Ticket override | Set on the ticket itself. |
| Epic override | Set on its epic; the tickets under it inherit. A milestone is an epic titled `M<N>: …`. |
| Project default | The project's default worker and its own routing config, which replaces global's. |
| Global | Andy's default routing, for projects without their own. Each size's tier (`sizeTiers`, default S → fast, M/L → strong; ADR-0232) is part of the config, so a project's own map counts at the project layer. |

### Default global quota policy
```
claude-sub:  reserve 20% (5h and weekly windows) → warn at 70%, pause dispatch at 80%
claude-api:  off by default; the same USD caps, a per-task budget, and the Console workspace limit (AI-260)
```
Missing or stale quota reading ⇒ treat as **unknown**: warn in UI, prefer next route, never assume headroom. One exception for dispatch (ADR-0434): a window that has never had a reading, while the subscription's other windows read fresh at ok, reads ok, because Claude Code reports the 5-hour window only once it warns.
Dispatch walks a tier's routes in order (`chooseRoute`, AI-261: M10.14): it skips a subscription at its pause level and a paid route the spend gate would refuse, and keeps each skip and why on the run (`routeSkips`). An unknown reading runs only if no other route has room and no route before it hit its reserve. Nothing left: dispatch idles with `quota_reserve` or `spend_cap`. A start by hand takes the first usable route.

Paid spend (ledger, caps, fail-closed rules): [`spend-and-caps.md`](spend-and-caps.md) (ADR-0129).
