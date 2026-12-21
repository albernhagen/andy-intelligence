# API-key Claude provider

`claude-api` runs Claude Code on an Anthropic API key instead of the subscription, billed pay-per-use. It is off until Andy enables it in routing. An API-key run's rate limits never count as subscription quota. No model has a price yet, so it can't start a task until prices exist.

**How it works:** each task first reserves its per-task cap in the spend ledger. The executor checks that the credential matches the run's billing (a pay-per-use run gets the API key, never the subscription token), then runs Claude Code under `--max-budget-usd`: the reservation less $0.25 for each of the executor's short check calls, which count in full when the task settles. A missing key, a mismatched credential or a missing reservation stops the task before the agent starts. The local runner never runs it.

**How to use:** nothing yet. Andy adds the key and the Console workspace limit (M10.16: Claude API key and workspace spend limit), then turns `claude-api` on in a project's routing (project settings → Models). Project AI has it on always (AI-435).
