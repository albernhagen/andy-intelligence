---
term: Integrator
order: 10
---

The agent task that runs the project's e2e command on the latest default branch once every ticket of an epic has merged (`integrate` step, ADR-0352). Its pass or fail is recorded on the epic; a cap that holds its start shows as `cap` on the epic until a scheduler pass starts it.
