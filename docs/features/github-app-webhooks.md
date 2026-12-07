# GitHub App + webhooks

Connect once in the UI (two clicks on GitHub); PR, check and workflow events on registered repos are then recorded once (replays no-op)

**GitHub API quota** (AI-574): CI events make few reads. A check starting or a workflow run event reads nothing; a finished check on a non-agent branch reads nothing; while other required checks on that commit still run, the gate, fix check and merge queue share one read and wait for the last check (a failing check is judged at once). Installation IDs, repos, branch rules and commit compares are cached briefly. Below 20% of the hourly limit the API logs `GitHub API quota low` (component `github-code-host`) once a minute.

**How to use:** Settings → GitHub (`/settings/github`: connect, install link, installed repos) → Connect, then Install on repos ([runbook](../runbooks/github-app.md))
