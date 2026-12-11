---
title: Chat turns try the Claude subscription first through the Claude Code CLI on the control plane, then the Claude API
status: superseded by 0273 (chat on the subscription removed; chat runs on the Claude API only)
date: 2026-12-01
amends: 0171 (a second chat route; the subscription token is now used for one kind of server call), 0051 (the token also sits on the control plane)
---

# 0185 — Chat on the Claude subscription

AI-461: Chat on the Claude subscription first, with the Claude API as fallback (epic AI-420: Interactive Claude in the web app). Andy asked for this and accepted the risk on 2026-12-01: he is the only user and wants everything built through Andy Intelligence on his Claude subscription.

## Context and Problem Statement

Chat steps (`brief-chat`, `plan-chat`, `ideate-chat`, `milestone-chat`) call the Claude API with a key, paid per use (ADR-0171). Agent tasks on GitHub Actions and the Mac already run on Andy's subscription (ADR-0051). ADR-0171 kept the subscription token off the server.

Anthropic's terms, read 2026-12-01 ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), [authentication](https://code.claude.com/docs/en/authentication)):

- Subscription sign-in is for "ordinary use of Claude Code and other native Anthropic applications"; developers building products or services "should use API key authentication". Enforced without notice.
- Allowed: an end user signing in to the unmodified Claude Code binary with their own subscription. `claude setup-token` is documented for CI and scripts.
- `claude -p` signed in with a plan still draws from the plan's limits (the June 2026 change was paused).

So a server that runs the real CLI for its one owner is a grey area, not a clear yes.

## Considered Options

| Option                                                                       | Consequences                                                                                                                             |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| A. Keep the API key; link the Console organization to the plan's API credits | No code. Clean on terms. $200 a month of included credits on Andy's plan. Andy does this too (runbook `claude-chat.md`).                 |
| B. Run chat turns on the Mac local runner                                    | Clean on terms. Only while the Mac is awake; the 30 s poll (ADR-0089) is too slow for chat without a new path. Later, if wanted.         |
| **C. Run the real `claude -p` on the control plane with Andy's setup-token** | Works with the Mac asleep, answers in seconds. Grey on terms; a block would also stop agent tasks. Opt-in, with the API key as fallback. |
| D. Send the OAuth token to the Messages API from our own code                | What Anthropic blocked in early 2026. Ruled out.                                                                                         |

## Decision Outcome

Option C, opt-in, next to A.

| Topic      | Decision                                                                                                                                                                                                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Switch     | `chat` on the `claude-sub` provider in routing (optional, unset reads off), per project or global defaults (ADR-0175). Web: "Use for interactive chat" under the Claude subscription. MCP: `set_provider_routing`. Logged like any routing change.                                             |
| Routes     | `chatRouteFor` returns up to two routes, both harness `direct`: `claude-sub` (when on and `chat` set), then `claude-api` (when on). Neither: chat is off. A subscription turn is its own run on provider `claude-sub`.                                                                         |
| Call       | A second `ChatModel` adapter (`apps/api/src/claude-cli-chat.ts`) starts Anthropic's unmodified Claude Code binary: `claude -p`, stream-json, the step's model. Our code never calls the Messages API with the token.                                                                           |
| No tools   | `--tools ""`, `--strict-mcp-config`, `--setting-sources ""`, `--disable-slash-commands`, `--no-session-persistence`; an empty folder as working directory and home, made per turn and removed; the environment is an allowlist (path, home, token, output cap). The model can only write text. |
| Output     | A step's output tool becomes the CLI's structured output (`--json-schema`): the reply first, then the tool's input or null. The reply is read out of the stream as it is written, so it still shows live. The conversation goes in as one prompt with earlier messages tagged by role.         |
| Web pages  | None on this route (the CLI would fetch from our network; ADR-0171 keeps fetches on Anthropic's side). A turn that names hosts runs on the Claude API when that provider is on; when it is off, the turn runs on the subscription without pages.                                               |
| Fallback   | No token, no binary, the process cap reached, or a failure before any reply text streamed: the same turn runs on the Claude API route as a second run, and the failed run says so. A failure after text streamed is the turn's result.                                                         |
| Spend      | Nothing is reserved or charged for a subscription turn. Its run shows an estimate at the Claude API's list price (`costIsEstimate`), as agent tasks on the subscription do.                                                                                                                    |
| Credential | Secret Manager `claude-subscription-token`, a `claude setup-token` token (one year), read per turn by the runtime service account, passed only to the CLI's environment, never logged. Andy adds its version by hand.                                                                          |
| Binary     | `@anthropic-ai/claude-code-linux-x64`, one exact version, sha512 checked in the Dockerfile, at `/opt/claude/claude` (`CLAUDE_BIN`). Not a pnpm dependency (about 400 MB). Updated by hand.                                                                                                     |
| Caps       | Two CLI processes per instance (`CHAT_CLI_PROCESSES`), refused not queued; one chat turn per project in flight and the 180 s deadline as before; output cap passed as `CLAUDE_CODE_MAX_OUTPUT_TOKENS`; 8 MB of CLI output. Service memory 512Mi → 1Gi (a CLI process peaks near 230 MB).       |

### Consequences

- Good: chat costs nothing extra while the plan has room; it keeps working when the subscription route can't serve a turn; the default is unchanged (off).
- Bad: a subscription token on an internet-facing service (risk R-AI-461); a grey area in Anthropic's terms, where a block would also stop agent tasks until the token is replaced or routing moves to the API key.
- Bad: chat turns draw from the same plan limits as builds, and don't feed the quota gauge or respect its pause level yet.
- Bad: the image grows by about 400 MB; the CLI version is bumped by hand; the conversation is flattened into one prompt, so prompt caching across turns is the CLI's own.
- Not proven live: built against the real CLI in a session, not yet run on Cloud Run with Andy's token.
