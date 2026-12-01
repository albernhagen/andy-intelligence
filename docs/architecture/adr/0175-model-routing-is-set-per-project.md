---
title: Model routing is set per project; global only supplies defaults
status: accepted
date: 2026-12-01
amends: routing-and-policy.md "Global config is the ceiling; project config can only narrow" (AI-238, AI-239)
---

# 0175 — Model routing is set per project

AI-435: Model routing set per project in project settings. Andy chose this on 2026-12-01.

## Context and Problem Statement

Routing (providers on/off and their quota levels, each tier's routes, each step's tier) had a global config that was a ceiling: a project's config could only narrow it. Andy wants each project to control its own routing, with global at most a default, and project AI to keep the Claude API on (chat) whatever global says.

## Decision

- **A project's own routing replaces global for that project.** `effectiveRouting` returns the project's config when it has one, else global's. No narrowing, no "wider than global" refusal on save.
- **Global is only the defaults** for projects that haven't saved their own (and the starting point when they first save). A later global change doesn't reach a project with its own config.
- **Always-on providers per project** (`ALWAYS_ON_PROVIDERS` in `packages/domain/src/route-resolver.ts`): project AI keeps `claude-api` on. Reads show it on; a save turning it off is refused (422 / MCP error).
- **Where it's edited:** project settings → Routing (web); Settings → Models edits only the global defaults. MCP `set_tier_routes`, `set_provider_routing`, `set_step_tier` with `project` follow the same rules.
- Unchanged: owner-only saves (`change_routing`), route compatibility (`routeProblem`), the audit log and revert, and **spend caps, which stay global ceilings** (ADR-0129).

## Consequences

- A project can turn on a paid provider global has off. Paid spend is still held by the global and per-project spend caps and the fail-closed spend gate, so the ceiling on money is unchanged.
- Turning a provider off globally no longer turns it off for a project with its own routing. To stop a provider everywhere: remove its credential (a paid task without its key doesn't start), lower the global spend caps, or pause dispatch; otherwise turn it off per project.
- A revert whose before values turn off an always-on provider is refused, like any such save.
- Subscription quota is shared across projects: a project that lowers its reserve or raises its warn, pause or daily task limit can use quota other projects wanted. Accepted: only Andy saves routing, and each save is logged (R-AI-239).
- A project's routing no longer drifts with global once saved; changing every project means editing each.
- Stored project configs need no migration: they are read as-is, now without narrowing.
