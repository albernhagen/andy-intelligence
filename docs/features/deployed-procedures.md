# Tasks use the deployed procedures

Every agent task reads its step's procedure and result schema at the commit the running control plane was built from, not at the latest `main` (AI-729, ADR-0250).

- **Why:** a merge that changes a result schema used to reach tasks before the control plane that checks their results was deployed. On Dec 9 three refine results were thrown away that way.
- **Where it comes from:** the deploy builds the image with `PLATFORM_SHA`; the task's context names it as `procedureSha`.
- **Actions:** only the procedures come from that commit; the profile and scripts stay at the executor's own commit. The task log says which commit it used.
- **Local runner:** checks out the platform at that commit.
- **Fallback:** no commit named, or the download failed: the executor's own commit, with a warning in the task log.
- **Managed projects:** the same, through the shared executor and control plane.

**How to use:** Automatic. A procedure change reaches tasks once its deploy finishes.
