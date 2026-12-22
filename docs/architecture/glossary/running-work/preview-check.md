---
term: Preview check
order: 8.5
---

Before an agent PR merges, an agent opens its preview (the PR's own Cloud Run tag) in a headless browser and records pass, fail or skipped for each of the ticket's acceptance criteria, with screenshots (`preview-check` step, ADR-0424). It starts when the PR's preview deploys, at most 3 times per PR head; a newer push replaces a check still waiting (ADR-0458). It never gates the merge.
