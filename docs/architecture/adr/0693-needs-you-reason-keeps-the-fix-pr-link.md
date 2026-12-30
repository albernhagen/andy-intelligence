---
title: A failed fix task's stored Needs-you reason keeps its PR's link
status: proposed (AI-1390; accepted when its PR merges)
date: 2026-12-30
amends: 0177 (the stored reason's fields)
---

# 0693 — A failed fix task's stored Needs-you reason keeps its PR's link

A fix task repairs a PR's failing checks or review findings. Nobody can start one by hand, so when it fails the Needs-you box has to send Andy to the PR. The reason ADR-0177 stores on the ticket didn't keep the PR's address, so the box couldn't link it.

## Decision

- **New stored field:** `Ticket.needsYouReason.pullRequest`, an optional URL. It is copied from the task's `fixRun.pullRequest`.
- **Written only for fix tasks,** and only when the address starts with `https://`.
- **Additive, no schema version bump.** It is absent for other steps and on reasons stored earlier. Those still show a next step and the task log.

## Consequences

- Good: the box, inbox and MCP link the PR without looking up the task.
- Bad: the address is a copy. It stays as stored until the flag is cleared.
