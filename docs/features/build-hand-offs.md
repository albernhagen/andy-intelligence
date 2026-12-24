# Steps a build leaves over

A build that couldn't finish part of its work in its run lists each leftover step in its result (`handOffs`, AI-989): what has to be done, why it was left over, and whether only Andy can do it. Before this, such steps sat as prose in the summary ("run make staticcheck", "paste the image digests") and nobody picked them up.

When the build stands (it opened its PR), each step becomes its own ticket, in the build ticket's epic, linking back to it:

- **The platform can do it:** a chore in **Ideas**. Move it to Up next to have it built, or drop it. It never builds on its own.
- **Only Andy can do it** (a credential only he has): assigned to Andy and flagged **A step for you** in Needs-you, with the step as its plan. Do it, then move the ticket to Done. A separate ticket, so the build's own ticket keeps its flag for its PR (such as waiting for Andy's merge).
- **A decision only Andy makes** (AI-1221, ADR-0570): assigned to Andy and asked as a question in Needs-you, with the build's context, 2 to 5 options and its recommendation. Each option says what picking it does: **build** sends the ticket to Up next (refine runs first), **close** moves it to Done with your answer as the reason. An answer that is none of the options moves nothing and leaves it as a step for you. Apply recommended covers these questions; one with no recommendation says so and waits for your answer. Autopilot never answers them. A decision the build wrote badly (no question mark, under 2 options, a recommendation that is no option, text too long) is filed as a step for you instead.

The PR's **Needs you** line lists the Andy-only steps (AI-1129). At most 3 tickets per build; further steps are written out in the build's report comment. A failed build files none (its retry would repeat them). Results written before this read as no steps.

**How it works:** the build schema (`platform/procedures/build.schema.json`) carries `handOffs` (each with an optional `decision`); the API reads it leniently (`handOffsOf`) and files the tickets after recording the run (`packages/domain/src/runs/hand-offs.ts`); an answer to a decision acts in `settleDecision` (`packages/domain/src/ticket-questions.ts`), so a replayed report files nothing twice.

**How to use:** Automatic. The build's comment lists the tickets it filed.
