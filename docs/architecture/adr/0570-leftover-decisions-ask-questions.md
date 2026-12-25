---
title: A build's leftover decision is asked as a question whose options build or close its ticket
status: proposed (accepted when Andy merges AI-1221's PR)
date: 2026-12-24
amends: 0452 (build hand-off steps become tickets)
---

# 0570 — A build's leftover decision is asked as a question whose options build or close its ticket

AI-1221. A build's hand-off step that only Andy can do was filed as "A step for you" with Move to Done (ADR-0452). Many of those steps were decisions ("Decide whether …"): Move to Done recorded no answer and started no work. On Dec 24, seven of ten items in project AI's inbox were like this.

## Decision Outcome

- **Build result:** each hand-off carries `decision` (null for every other step): a question ending in `?`, context, 2 to 5 options each with a consequence and an `effect` (`build` or `close`), and a recommended option or null. Only on an Andy-only step. Read leniently: a decision that breaks any rule (no `?`, under 2 options, a recommendation that is no option, repeated labels, text over its cap) is dropped whole, and the step is filed as "A step for you" as before. Never a rejected result.
- **Filing:** the ticket is filed as before (Ideas, assigned to Andy), flagged for its questions, and the decision is asked as an ordinary open question (`choices[].effect` set). No new store: `QuestionChoice` gains an optional `effect`, absent on every other question. If the question can't be asked, the ticket falls back to the `todo` flag.
- **Answering:** an answer equal to a `build` option puts the ticket in Up next (refine runs first, since it has no Ready fields); a `close` option moves it to Done (forced, as Backlog → Done isn't a pipeline step) with "Decided: <answer>" as the move's reason. Any other answer moves nothing and flags `todo` naming it. A ticket Andy moved meanwhile keeps his move.
- **Autopilot:** the question has no cost rating, so Autopilot never answers it (`no_cost_rating`; the ticket is unscored too). Only Andy's answer or his Apply recommended click does, so an agent-made ticket still never starts a paid run without him. A question with no recommendation says so in its context and Apply recommended leaves it out.

### Consequences

- Good: leftover decisions record Andy's answer and act on it; Apply recommended covers them.
- Bad: the agent chooses which options build and which close. Andy reads each option's effect before answering, and a build option only reaches Up next, where refine and the Ready checklist still apply.
- One in, one out: replaces the Move to Done button on decision hand-offs; no new screen, setting, store or Needs-you reason.
