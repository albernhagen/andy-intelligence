# Threat model: chat on the Claude subscription

A second route for the chat turns in [`chat.md`](chat.md) (AI-461, ADR-0185). PRs that change this area update this file.

Opt-in per project (`chat` on the `claude-sub` provider). Risk: [R-AI-461](risks/R-AI-461.md). Adapter: `apps/api/src/claude-cli-chat.ts`.

- **What runs:** Anthropic's unmodified Claude Code binary (`claude -p`), one exact version, sha512 checked in the Dockerfile. Our code never sends the token to the Messages API.
- **No tools:** `--tools ""`, no MCP servers, settings files, skills or saved session; an empty folder as working directory and home, made per turn and removed; an allowlisted environment (path, home, token, output cap), so no control-plane setting reaches the CLI. The model can only write text: no shell, files or web pages. The adapter also reads the CLI's start-up tool list and kills a turn that lists any tool (bar its own structured-output one) or MCP server.
- **Web pages:** never on this route. A turn that names hosts runs on the Claude API (when on), where Anthropic fetches.
- **Fallback:** no token, no binary, the cap reached, or a failure before any reply text: the turn runs on the Claude API route as a second run.
- **Caps:** two CLI processes per instance (refused, not queued), the same one turn per project and 180 s deadline, 8 MB of CLI output, output tokens capped by `CLAUDE_CODE_MAX_OUTPUT_TOKENS`.
- **Logs:** model, stop reason, usage, exit code and the last 300 characters of the CLI's stderr with the token cut out; never the conversation, the reply or the CLI's own error text (tested).
