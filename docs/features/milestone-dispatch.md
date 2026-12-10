# Milestone dispatch rule

Refine, build and night-launch dispatch start a ticket only when its milestone is approved, or it has none (ADR-0131: Milestones; AI-306: M4.36). A ticket's milestone is its top-level epic's. A held ticket stays where it is:

| Where                             | What it shows                                                                                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Ticket status line (MCP `status`) | In Up next or Ready: "Waiting: Milestone M6: Dev to prod is parked" (or "is not reviewed")                                  |
| Project dispatch decision         | `milestone_held` when that is the only reason no Ready ticket started: "Ready tickets wait: their milestone isn't approved" |
| Night launch                      | refused, with the same reason in its list of problems                                                                       |

Fails closed: a milestone that can't be read holds its tickets ("Milestone <id> can't be read"). A ticket with no milestone runs as before, so nothing changes until a project has milestones. Each dispatch reads each milestone once (`get`, never the project's list) and at most one more epic per child epic.

**Milestones in order (AI-482, ADR-0194):** a project switch, off by default. On, a ticket in an approved milestone also waits while an earlier approved milestone (roadmap order) isn't done; parked and not-reviewed milestones don't hold later ones. Done: every top-level epic Done (archived and Cancelled left out); an approved milestone with no epics yet holds the ones after it. When the last epic is Done, the next dispatch event starts the next milestone's tickets. Status line: "Waiting: Milestone M1: Setup goes first (milestones in order)". A done milestone whose review isn't marked done also holds later ones (AI-483, [milestone-review.md](milestone-review.md)): "The review of milestone M1: Setup isn't marked done (milestones in order)". Reads: one milestone list per pass, one query per earlier approved milestone.

**How to use:** approve or park a milestone (AI-304: M4.34 adds the tools); MCP `status` with a ticket's key shows why it waits; `status` without one shows the project's last dispatch decision. Milestones in order: Project settings → Automation → **Milestones in order**, or MCP `set_setting` `milestonesInOrder` (`project`, `value`: true or false).
