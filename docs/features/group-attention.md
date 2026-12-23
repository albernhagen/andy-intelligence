# Attention on epics and milestones

Each epic and milestone shows the highest [Attention](../architecture/glossary/planning/attention.md) among its tickets, so Andy can see which groups need him (AI-1050). The badge reads "up to high attention" (high is tinted); with no scored ticket there is no badge. Cancelled tickets don't count; Done ones do. Each surface counts the same tickets as its progress: the epic panel and `status` count the epic's own tickets; the roadmap and milestone page also count its child epics' tickets; a milestone takes the highest of its epics.

**How it works:** the domain (`highestAttention` in `packages/domain/src/scores.ts`) reads each ticket's Attention and keeps the highest; null when none is scored. The API computes it on every read of the epic roll-up, the roadmap and the milestone map, from the ticket lists those reads already make, inside their caps and project access checks. Nothing is stored on the epic or milestone.

**How to use:** see it on the epic panel beside its progress, on each epic row of the roadmap and milestone page, and in the milestone page's summary. Over MCP: `status` on an epic returns `epic.attention`; `roadmap` returns `attention` on each milestone and epic; `milestone_map` returns it on each epic and adds "up to high attention" to the epic's text line. `null` means none of its tickets is scored.
