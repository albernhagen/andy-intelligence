# Project brief

Each project's product context in `docs/product/brief.md` (ADR-0053): written from the onboarding answers as a PR Andy merges. Agent tasks read it: at dispatch the control plane puts it in the prompt as untrusted, escaped, capped data; refine gets all of it, plan and build the Architectural expectations (ADR-0117), which include the design direction and where the design file lives (ADR-0132). No brief: the task starts without one.

**Draft it from notes (AI-412, ADR-0167):** the brief step opens on "Start from your notes". Paste everything (ideas, links, docs); **Draft it for me** starts a read-only `draft-brief` agent task that reads the notes, the repo and pages on the hosts the notes link (only those, at most 20), then returns every answer, a research summary, its sources and questions. **Use this draft** fills the form. Andy answers the agent's questions in place and adds any feedback; **Redraft with my answers** revises it, as many rounds as he likes. The brief PR also adds `docs/product/research.md`. Short project: **Skip, fill in by hand**. MCP: `start_draft_brief`, `brief_draft`.

**How to use:** MCP `submit_brief` with the answers from [`onboard.md`](../../platform/procedures/onboard.md), then merge the brief PR. MCP `brief_status` says whether it is on the default branch yet, with discovery's prefill, as the setup path (AI-373) shows it.
