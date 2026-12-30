# 2026-12-30: A fix task that pushed nothing gets one retry (AI-1391)

Three medi PRs (543, 545, 546) sat with a failed adversarial review after their fix task: the agent job passed, the publish job was skipped, and nothing ran again. In the executor workflow a skipped publish job means the agent's result held nothing to push (text only, a claimed fix with no change, or a change the project's checks failed on). A publish job that runs and can't push shows as failed, not skipped.

Now a fix task that pushed nothing records which of the two it was. It gets one more fix task on the same head when that can help, inside the PR's cap. Otherwise its Needs-you row names the cause and the Ready tickets waiting on the PR's files ([ADR-0708](../architecture/adr/0708-fix-that-pushed-nothing-retries-once.md)).

Not checked: whether AI-1357 (fixes on medi PRs push) is live, since the build sandbox can't read medi's runs.
