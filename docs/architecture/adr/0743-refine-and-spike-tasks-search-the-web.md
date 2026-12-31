---
title: Refine and spike tasks may search the web, capped and recorded; every other task stays offline
status: proposed (AI-1472; accepted when its PR merges)
date: 2026-12-31
amends: 0145 (agent tasks keep no web access)
---

# 0743 — Refine and spike tasks may search the web

AI-1472.

## Context

Some tickets rest on an outside fact: a library's current API, a price, a vendor's limit. Agent tasks were offline, so refine guessed or asked Andy, and he started a Claude session to look it up before the build. ADR-0145 kept tasks offline because web access is a way in for hostile text while the model credential is in reach.

## Decision

- **Who.** Refine, and the build step of a spike ticket. Build, fix, sync, improve and every other step stay offline. An eval task never searches, so its result doesn't depend on that day's web.
- **Search only.** Claude Code's WebSearch, which the model provider runs. WebFetch stays denied, so no task opens an address it picks. Subagents are denied too, so the cap and the list cover every call.
- **The control plane decides.** The cap (5, one constant) is set when the task starts and sent in the run context. A ticket type changed later turns nothing on. The executor accepts a cap only on refine and build, at most 10, and never on an eval.
- **One turn.** Claude Code counts its limit per turn. Every tool that starts a later turn (wake-ups, monitors, schedules, workflows, background commands) is off for these tasks, so the limit can't refill.
- **Its own profile entry.** `refine-search` is refine plus WebSearch. `spike` is build's entry and sandbox plus WebSearch. The script that builds the profile refuses a loosened entry, a missing cap, and WebSearch on any other step.
- **The list comes from the log.** The executor reads each call from the task's own log: the query, whether it was refused, and how many searches the provider ran for it. The agent isn't asked.
- **Findings are data.** Refine returns `webFindings`: a claim and an https source each, at most 10. The executor drops one whose page no search in the log returned. A split passes them to the new tickets. The build prompt carries them in one escaped block marked untrusted. A spike puts its links in its findings doc.

## Rejected

- **Page fetching:** an address can carry data out, and a page carries far more hostile text in.
- **Letting builds search:** they write code that can merge on its own. Findings reach them through the ticket, where Andy can read and remove them.
- **A spike with no shell:** it could not run the code a spike often has to try. Its shell has the build's sandbox, and its PR passes the same gate.
- **A per-project switch or cap setting:** one more setting for a small, fixed cost.

## Consequences

- A search returns titles and links, not pages. Some facts stay open, and refine then asks as before.
- A query leaves the project. The prompt forbids private text in it, but nothing checks that before it is sent (R-AI-1472).
- The cap counts calls. For one call the provider may search up to 8 times, in its own words, and Claude Code has no setting to change that. The task page shows the count, not those words. On the API key a search costs about a cent: usually a few cents a task, $0.40 at worst. Subscription tasks use quota.
- It replaces starting a session to look something up before a build.
