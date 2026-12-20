---
term: Integrator
order: 8
---

After every ticket of an epic has merged, an agent task runs the project's e2e command on the latest default branch and records whether it passed on the epic (`integrate` step, ADR-0352). A pass closes the epic; a failure opens bug tickets inside it, and the epic can't close until a later run passes (ADR-0357). When a cap holds it, the epic reads "Integrator waits: cap" until a scheduler pass starts it.
