# Fix tasks

When every required CI check has finished on an open agent PR and one failed, a fix task gets the end of the failing logs, fixes the cause on the PR branch, reruns the checks and pushes one commit (no force). At most 2 per PR, one per PR head; global cap, not the dial; pause and quota apply. Couldn't fix, or a third failure: Needs you, with the reason. Review-agent findings, human PRs and PRs that change dependency files are left alone (ADR-0178).

**How to use:** Automatic once Builds are on. The ticket shows "Started a fix task: … failed on PR #…", then "Pushed a fix …" or "Needs you: …"
