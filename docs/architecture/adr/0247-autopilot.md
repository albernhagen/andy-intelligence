---
title: Autopilot takes the recommended choice on routine Needs-you items, per project, on by default, logged with Undo
status: proposed
date: 2026-12-10
amends: 0189 (an item it settles never waits in Needs-you), 0208 (Autopilot accepts or rejects config proposals as `autopilot`)
---

# 0247 — Autopilot

AI-717, epic AI-716. On Dec 10 all 16 rows in Needs-you (6 config proposals, 9 failed tasks whose only action was "Start again", one flag with no reason) needed nothing from Andy but a click on the main button; he took every config proposal recommendation on MEDI. Andy asked for an Autopilot that takes those choices for him, across the whole platform, with manual buttons as fallbacks.

## Decision Outcome

| What         | Decision                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Switch       | `Project.autopilot`, on by default for every project, managed ones included (automation by default); Settings → Automation and MCP `set_autopilot`. Off: everything waits for Andy as before.                                                                                                                                              |
| Who acts     | A new code-only actor `autopilot` (`EventActor`). `can` lets it do only `AUTOPILOT_ACTIONS` (today `decide_config_change`); every other owner action, Undo included, refuses it. No request can name it.                                                                                                                                   |
| Act or ask   | One rule per kind of item. Act on the item's recommendation; ask when there is none, Andy undid an earlier choice on it, the daily cap is used, or it spends money, touches secrets or cloud settings, merges a kept path, or changes the project's goal. Each ask reason has one sentence (`AUTOPILOT_ASK_TEXT`) for the item.            |
| Config       | After every sweep, pending proposals with a recommendation are accepted or rejected as it says (accept opens the rules PR; Andy merges it, a kept path). Platform feedback is left alone: its routing has its own daily cap (ADR-0214).                                                                                                    |
| Caps         | 10 actions per project per rolling 24 hours, 5 per pass (ADR-0191). Each action takes its slot in the per-project log in one transaction before acting and gives it back if the action fails.                                                                                                                                              |
| Log and Undo | `AutopilotLog`, one record per project (last 100 actions): kind, item, the recommendation followed, the PR opened, undone by and when. Undo (owner only) puts the item back for Andy: a decided proposal is pending again, its open rules PR closed first; refused once the PR merged. An undone item is never decided by Autopilot again. |
| Later slices | AI-718 restarts failed tasks once something changed; AI-719 settles move-to-Done causes and reasonless flags; AI-720 answers recommended optional questions and approves complete drafts; AI-721 adds the digest section and a "Why you" line to every item left. Each adds its action to `AUTOPILOT_ACTIONS` here.                        |

### Consequences

- Good: routine clicks disappear; Needs-you holds only what needs Andy's judgement, money, secrets, cloud or kept paths.
- Good: one place shows what Autopilot did, with Undo.
- Bad: a wrong recommendation is acted on before Andy sees it; Undo and the daily digest (AI-721) are how he catches it, and recommendations are fixed rules, not model output.
- Risk: [R-AI-717](../../security/risks/R-AI-717.md).
