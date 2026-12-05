# New project setup path

A new project opens on its setup path, `/p/<project>/setup` (AI-373, AI-381): one card at a time, from a new repo to the first agent task. Each card's buttons stick to the bottom of the screen, so its one main button is always in view (AI-534). It shows every step of runbook [`managed-project.md`](../runbooks/managed-project.md) in its order (the step table there says how each is checked), with Write the brief, Plan milestones and Approve the plan before the proving refine.

- **Repo limits** sit above every step (public, default branch `main`, `pnpm-lock.yaml`, `.nvmrc`, one repo); each failure is named.
- **Hand steps** show a one-line instruction, each command with the repo filled in and Copy, and the GitHub page. They open in any order.
- **Finish the baseline PR (AI-524):** while baseline files are missing, the step finds the App's open baseline PR and fills its finish command (sha, branch, deploy kind) and links that PR; with the App's update PR open instead (an onboarded repo whose baseline moved on, ADR-0202) it links that PR with nothing to run (AI-525); with neither it keeps the placeholders and says why.
- **Status:** Done, Not yet or Can't tell, read live through the App. Actions settings are read once the App has Administration; the reviewer token counts as set while a review agent's finished review is among the repo's 30 newest pull request comments: proof it worked then, not a check of the token now; the secret is never read (AI-446). Where it can't read or a read fails: **Mark done**, stored with who and when, shown as "Marked by hand".
- **Add project** shows the repo and App steps first: a project needs its repo, with the App installed, to be created.
- **Model routing (AI-439, AI-541)** comes after the GitHub steps and before the brief, whose chat is the first step to use it. The card shows what each step runs on in two groups: chat in the web app (your subscription when its chat switch is on, else the Claude API, paid per use) and background steps (agent tasks and jobs nobody waits on; the subscription by default). It confirms itself: a new project saves the global defaults as its own routing when created, and an older one saves them once on its first setup read (logged in Changes). **Change the routing** opens project settings → Models. **Save this routing** shows only if that save failed. It is never marked by hand.
- **GitHub steps before the brief:** the brief is a PR whose checks need the baseline and reviewer token.
- The app never runs a step or sees a token. A domain test keeps the commands equal to the runbook's.
- The board's What's next card ([whats-next.md](whats-next.md)) shows the next step and how many are left until setup is done, also after the first stories exist (AI-430). The palette's "Setup" always opens the path.
- **First stories (AI-430):** approving milestones makes epics, not stories. The board's What's next card names the first epic with no stories and links to it; Needs-you lists those epics under "Epics to break down" (the first approved, unfinished milestone's) until the project has its first story. On the epic, **Draft tickets** drafts them for approval.
- **Prove one refine** is certain for a project with 20 or fewer tickets: each ticket's own tasks are read when the 50-task window is full. "Can't tell" shows only past both.

Routes (owner only): `GET …/brief`, `GET …/onboarding` (`?refresh=true`: Check again), `POST …/onboarding/marks`. MCP `project_setup` returns `onboarding` and takes `mark`. Model routing by hand: `POST …/routing/confirm`, MCP `confirm_routing`.

**How to use:** picker → Add project. Come back from the board's What's next card, or the palette (Cmd/Ctrl-K) → Setup.
