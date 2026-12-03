---
title: "Milestone end reviews: architecture, security and product, when a milestone finishes"
status: accepted (Andy, 2026-12-03: AI-483, reviews after each milestone)
date: 2026-12-03
amends: 0194 (what holds the next milestone)
---

# 0200 — Milestone end reviews

AI-483. Per-PR reviews (adversarial, security) never see a milestone whole, and the system security review runs weekly on this repo only. Andy wants an architecture, security and product review when each milestone finishes, with findings he can act on before the next one starts.

## Decision Outcome

| Topic           | Decision                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger         | When a top-level epic reaches Done (ADR-0164's sync, or Andy closing an epic waiting for his check), and that finishes its approved milestone (ADR-0131's computed done), one `milestone-review` agent task starts. Only a milestone's first completion starts one by itself; a reopened and re-finished milestone doesn't.                                                                        |
| Task            | New run step `milestone-review`: read-only (Read, Glob, Grep) on the cloud executor, strong tier, 80 turns, 45-minute deadline, never retried. Procedure `platform/procedures/milestone-review.md`; result schema beside it. The run carries `milestoneId` (additive Run field) instead of a ticket.                                                                                               |
| Prompt          | Fixed text first, then one JSON-escaped `<milestone-data>` block: the milestone (name, outcome, case, spec) and each epic with its Done tickets (key, title, type). The agent reads the brief, ADRs, threat model and code itself.                                                                                                                                                                 |
| Result          | Three sections, `architecture`, `security`, `product`, each a summary and at most 10 findings (title, severity low to critical, evidence, suggested ticket, optional epic key). A result missing a section fails the run; nothing is recorded.                                                                                                                                                     |
| Storage         | `projects/{p}/milestoneReviews/{milestoneId}` (`MilestoneReviewStore`), apart from the milestone so the roadmap's list never carries findings. Status `running`, `waiting`, `failed`, `done`; starts used; the latest result and Andy's decision per finding. Optimistic concurrency on `updatedAt`; a decision is recorded before its ticket is made, so racing decisions can't make two tickets. |
| Decisions       | Per finding: **Create ticket** (in Ideas, under the epic the finding names, else the milestone's first epic; the finding and its evidence in the body) or **Dismiss** with a reason. Then **Mark review done**. Owner only.                                                                                                                                                                        |
| Needs-you       | A `waiting` or `failed` review is a Needs-you decision (web inbox "Milestone reviews", header count, MCP `list_needs_me` `milestoneReviews`), with a one-line reason and what to do (AI-473), linking to the milestone page's review section.                                                                                                                                                      |
| In order        | With `milestonesInOrder` on (ADR-0194), a finished milestone whose review exists and isn't marked done holds later milestones: "The review of milestone X isn't marked done (milestones in order)". One `listOpen` query per dispatch pass. A milestone with no review (finished before this, or reviews off) holds nothing.                                                                       |
| Caps (ADR-0191) | At most 3 starts per milestone, the automatic one included; one in flight per milestone; the dial, global cap and spend caps apply. A start that fails (dial full, no executor, spend cap) is stored as `failed` with the reason, so it reaches Needs-you instead of vanishing, and doesn't use up a start; it holds the next milestone until Andy restarts it or marks it done (fail closed).     |
| Parity          | Web: milestone page section and inbox. MCP: `milestone_review`, `start_milestone_review`, `decide_milestone_review_finding`, `mark_milestone_review_done`.                                                                                                                                                                                                                                         |

### Consequences

- Good: each milestone ends with one read of what it shipped, and the next waits for Andy's decisions only when he asked for milestones in order.
- Good: bounded spend: 3 tasks per milestone at most, no automatic rerun.
- Bad: turning a finding into a ticket reopens its epic, so the milestone is no longer done until that ticket is done or cancelled; with milestones in order the next milestone waits for it too. This is on purpose: a follow-up belongs to the milestone that left it.
- Bad: the agent has no git history (no Bash): it reviews the code as it is now, guided by the shipped tickets' titles.
- Not done here: Needs-you email for a waiting review; dispatching a managed repo's system security review workflow.
