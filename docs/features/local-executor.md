# Local executor (retired)

Retired by AI-767 (ADR-0294): every agent task runs on GitHub Actions. The Runs on setting, Settings → Your computers, the runner routes and MCP `list_runners`, `revoke_runner` and `set_executor` are gone. Projects and tickets stored with executor `local` load as before and run on Actions.

**How to use:** nothing to do. `apps/local-runner` and the runner store stay, unreferenced, until AI-830 deletes them.
