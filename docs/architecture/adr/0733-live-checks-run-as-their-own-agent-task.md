---
title: Tickets that ask what really happened run as their own read-only agent task
status: proposed (AI-1468; accepted when its PR merges)
date: 2026-12-31
---

# 0733 — Tickets that ask what really happened run as their own read-only agent task

AI-1468.

## Context

Some tickets ask for no change: did a fix task's commit reach the PR, what did a log say, does a check agree with the real result. A build can't answer them: its sandbox has no network and it fails when it opens no PR. The post-deploy check covers only pages visible without signing in. They waited for a Claude session.

## Decision

- **A mark on the ticket.** Refine sets `Ticket.liveCheck.reads`: up to 10 tickets, PRs, workflow runs or agent tasks. A Ready ticket with it runs the new `live-check` step instead of a build. A field, not a ticket type: the Ready checklist, board and filters stay as they are.
- **The control plane reads, the agent judges.** The evidence goes into the prompt as untrusted data, at most 30 items and 60,000 characters. The agent gets Read, Glob and Grep, and no credential, network or new permission.
- **Which projects.** Only the ticket's own, or one its text names, that its owner can read. Refine's list alone is agent text and opens nothing.
- **Private data.** GitHub Actions prints a step's inputs, so the prompt is in the workflow log. When the task's repo isn't known to be private, evidence from a repo not known to be public is left out before it is read.
- **The control plane checks the verdict.** Each `proved` or `wrong` must quote a line that is in the evidence it cites; else the criterion is unsettled. What an agent said of its own work (comments, summary, own checks) is marked as a claim and settles nothing. Logs are read without what GitHub prints before each step (script, `with:`, `env:`), since the executor passes the agent's report there.
- **What each result does.** All proved: Done. Any wrong: one bug ticket that blocks this one, so the check runs again after the fix. The same criterion wrong again once its bug is closed: Up next, for refine to list newer evidence, never a second bug for it. A criterion without a bug gets one. Otherwise: Ideas, with what is missing. No new Needs-you reason.
- **Failed reads.** GitHub's limit or an outage makes the start wait; only a read that was answered counts as missing evidence, or one that kept failing for 6 hours without a long gap. The ticket says that it waits, at most hourly.
- **Unmarking.** Refine's explicit null, the ticket page or MCP removes the mark.
- **Caps.** 7 logs read, 30 turns, 45 minutes, 3 tasks per ticket, and the usual dial, quota and spend rules.

## Rejected

- **Read tools or a token for the agent:** a new credential on a runner that reads untrusted text (ADR-0099 rejected the same).
- **Running a private project's check in that project's repo from another project's ticket:** a run may only use its own project's repo (ADR-0096).
- **Done on a wrong result:** the ticket's criteria aren't true yet, and its epic would close.
- **Trusting the agent's verdict as it is:** one steered line in a log would close the ticket.

## Consequences

A check can only read what the platform records; one that needs an action still waits for a person or a session. A public project's ticket can't check a private project: the ticket belongs in the private one.
