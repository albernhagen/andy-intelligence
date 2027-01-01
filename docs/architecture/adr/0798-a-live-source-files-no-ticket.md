---
title: A check against an outside service files no "CI never runs" ticket
status: proposed (AI-1582; accepted when its PR merges)
date: 2027-01-01
amends: 0785 (a live source no longer names a standing ticket)
---

# 0798 — A live source files no "CI never runs" ticket

AI-1582. ADR-0785 gave every live source (a check that needs an outside service) one ticket per project, "CI never runs: live source", asking for a CI job that runs it. The name is a kind, not a check: it doesn't say which service, so nobody can write that job, and the ticket's one criterion can't be shown met.

## Decision

A live source files no ticket and is added to none. The build's comment and the PR's **Not run in the build** list still name it. Commands, browser looks and emulators are settled as before.

## Rejected

- **Keep the ticket for Andy or refine to cancel:** it costs a refine or build run in each project to reach the same answer.
- **Put the build's words in the ticket, to say which service:** ADR-0785 keeps free agent text out of Up next.

## Consequences

- Good: no queued ticket that no CI change can close.
- Bad: a live source that CI could run, with a secret or a recorded response, is no longer raised by the platform. The PR still names it.
- A "live source" ticket already open stays until it is closed; later builds aren't added to it.
- Managed projects get it with no change: the control plane does this for every project.
