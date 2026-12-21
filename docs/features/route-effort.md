# Effort on routes

A route can name an effort level: `low`, `medium`, `high`, `xhigh` or `max` (AI-675). Effort is how hard the model thinks before it answers: lower is faster and uses fewer tokens, higher suits hard work. Left out, the model uses its own default, which is what every route did before. No default route names one.

- **Agent tasks:** the route's effort reaches Claude Code as `--effort` on Actions (`claude-executor.yml`, checked in the `context` job) and on the local runner. Managed projects get it the same way: their tasks run through the same executor.
- **Chat steps:** carry the effort of their tier's first Claude route, sent to the Claude API as `output_config.effort`.
- **Refused on save, with the reason:** effort on any agent tool but `claude-code`, and a level the model doesn't take (older Claude models take none; Opus 4.5 takes low to high; 4.6 models take no `xhigh`).

**Why no levels are set yet:** the harness audit (AI-667) asked for effort per route, picked against an eval set. That set (AI-700 to AI-703) isn't built, so this ships the setting only. Pick levels once it can show the before and after.

**How it works:** a route's effort is saved with the model settings. Agent tasks pass it to Claude Code as `--effort`, on Actions and on the local runner; chat steps send it to the Claude API as `output_config.effort`.

**How to use:** Settings → Default models (or a project's Models), open a Claude route, pick Effort; the route line then shows "· high effort". MCP `set_setting` `tierRoutes` takes `effort` on each route.
