# Steps a build leaves over

A build that couldn't finish part of its work in its run lists each leftover step in its result (`handOffs`, AI-989): what has to be done, why it was left over, and whether only Andy can do it. Before this, such steps sat as prose in the summary ("run make staticcheck", "paste the image digests") and nobody picked them up.

When the build stands (it opened its PR), each step becomes its own ticket, in the build ticket's epic, linking back to it:

- **The platform can do it:** a chore in **Ideas**. Move it to Up next to have it built, or drop it. It never builds on its own.
- **Only Andy can do it** (a credential or decision only he has): assigned to Andy and flagged **A step for you** in Needs-you, with the step as its plan. Do it, then move the ticket to Done. A separate ticket, so the build's own ticket keeps its flag for its PR (such as waiting for Andy's merge).

The PR's **Needs you** line lists the Andy-only steps (AI-1129). At most 3 tickets per build; further steps are written out in the build's report comment. A failed build files none (its retry would repeat them). Results written before this read as no steps.

**How it works:** the build schema (`platform/procedures/build.schema.json`) carries `handOffs`; the API reads it leniently (`handOffsOf`) and files the tickets after recording the run (`packages/domain/src/runs/hand-offs.ts`), so a replayed report files nothing twice.

**How to use:** Automatic. The build's comment lists the tickets it filed.
