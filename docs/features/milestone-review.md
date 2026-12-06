# Milestone review

When a milestone's last epic reaches Done, an agent reviews what the milestone shipped in three passes: **architecture** (brief, ADRs, agent rules), **security** (threat model, entry points, credentials) and **product** (the milestone's outcome and case against what shipped) (AI-483, ADR-0200). Its findings wait for Andy.

| Where               | What                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Milestone page      | **Milestone review** section: status, summary, the three sections; each finding with severity, evidence and its suggested ticket                                     |
| Each finding        | **Create ticket** (in Ideas, under the epic it names, else the milestone's first epic; reopens that epic) or **Dismiss…** with a reason                              |
| Whole review        | **Mark review done**; **Start review** / **Review again** (at most 3 per milestone, the automatic one included)                                                      |
| Needs-you           | Inbox **Milestone reviews**: each waiting or failed review, why, and what to do; counts in the header                                                                |
| Milestones in order | On: the next milestone's tickets wait until the review is marked done ("The review of milestone M1: Setup isn't marked done"). Off: the review never holds anything. |
| A start that failed | Stored as failed with the reason (e.g. the dial was full), so it shows in Needs-you: start it again, or mark it done                                                 |

Each landed result and each decision is also stored in the [system review record](system-review-record.md) as one run per section (AI-583).

Terms: a **finding** is one problem with evidence; its id is its section and number, e.g. `security-2`. **Starts** count every task started for the milestone.

**How to use:** open the milestone from Needs-you or the roadmap; decide each finding, then **Mark review done**. Over MCP: `milestone_review` (read), `start_milestone_review`, `decide_milestone_review_finding` (`ticket`, or `dismiss` with `reason`), `mark_milestone_review_done`; `list_needs_me` lists waiting ones as `milestoneReviews`. By hand: follow `platform/procedures/milestone-review.md`.
