# Architecture foundation

A managed project's design for agents to follow and review agents to judge against (AI-494). One PR on the project repo adds only what is missing:

| File                                                        | Written                                                                                                                  | Holds                                                                                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/architecture/overview.md`                             | Only when absent; never overwritten                                                                                      | Purpose and goals, the brief's architectural expectations, the layer table, a components stub, open questions                                                           |
| `docs/architecture/adr/0001-architecture-from-the-brief.md` | Only when `docs/architecture/adr/` has no `NNNN-*.md`                                                                    | The brief's stack, cloud, environments, constraints and quality bar as the first decision                                                                               |
| `AGENTS.md`                                                 | Block between `<!-- andy:architecture:start -->` and `…:end -->` added, or replaced when out of date; the rest untouched | Layering, testing, ADR, overview (own file per feature, AI-1461) and conflict rules. Fixed text: brief text never enters `AGENTS.md`, which agents load as instructions |

- No brief on the default branch, or nothing missing: no PR, with the reason.
- A repo with its own `docs/architecture/ARCHITECTURE.md` (like andy-intelligence) already has its architecture and agent rules: no `overview.md`, first ADR or `AGENTS.md` block (AI-1095).
- **Caps:** 5 PRs per instance per rolling hour; status reads cached a minute per project.
- The PR touches `AGENTS.md`, a kept path (ADR-0124): Andy merges it.

**How it works:** approving a plan change opens the PR on its own (never holding up or failing the approval). The control plane renders the files from the merged brief (`docs/product/brief.md`) with no model call and opens the PR on the project repo.

**How to use:** Project settings → Setup (`/p/<project>/settings#setup`) → Architecture foundation shows each file as present, missing or out of date, with **Open architecture PR** (owner only). Use it for projects set up before AI-494 (e.g. MEDI) and after a baseline change to the block. MCP `architecture_status`, `seed_architecture`.
