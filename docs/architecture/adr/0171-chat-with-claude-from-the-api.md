---
title: Interactive steps call the Claude API from the control plane, with web fetch run by Anthropic on hosts Andy linked
status: accepted, amended by 0185 (chat may try the Claude subscription first), which 0273 withdrew
date: 2026-12-01
amends: 0129 (prices for the chat models), 0167 (the brief can be drafted in a chat as well as by the agent task)
---

# 0171 — Chat with Claude from the API

AI-420: Interactive Claude in the web app; AI-423: Claude chat gateway behind the spend caps. Andy chose this, and Opus 5.5 as the default model, on 2026-12-01.

## Context and Problem Statement

Drafting the brief runs the `draft-brief` agent task on GitHub Actions (ADR-0167): queue, runner start, checkout, up to 60 turns. One round takes 5 to 30 minutes, and every redraft repeats it. Andy wants conversational steps in the web app (the brief first) to answer in seconds, like a chat.

## Decision Outcome

| Topic      | Decision                                                                                                                                                                                                                                                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Call       | The control plane calls the Claude API (Messages API, streamed) through a `ChatModel` port. One chat turn is one run on a chat step (`brief-chat`), harness `direct`, provider `claude-api`, no ticket. Never an agent: no repo, no shell, no file tools.                                                                                |
| Credential | A Claude API key in Secret Manager `claude-api-key`, read by the runtime service account on each turn, never logged. Andy adds its version by hand. No version, or a blank one: chat is off. The Claude subscription token is not used for server calls.                                                                                 |
| Switch     | The `claude-api` provider in routing settings (off by default) turns chat on; a project can turn it off for itself.                                                                                                                                                                                                                      |
| Model      | Follows the chat step's tier in routing: frontier and strong use `claude-opus-5-5` (default: `brief-chat` is on strong), fast and cheap `claude-sonnet-5-5`. Prices for those two are in code (`CLAUDE_API_PRICES`); any other model has no price and is refused.                                                                        |
| Spend      | Each turn reserves the per-task cap in the spend ledger before the call (ADR-0129), then sizes its output cap and page fetches so the worst case fits; it settles from the reported usage, or in full when usage is unknown. No retries. The Anthropic workspace spend limit is the second layer.                                        |
| Web pages  | Anthropic's server-side web fetch, with `allowed_domains` set to the hosts the caller passes (ADR-0167's host rule: public DNS names from Andy's own text, never from model output, at most the draft-brief cap). Pages are fetched by Anthropic, never from our network. At most 5 pages a turn, 20,000 tokens each. No hosts: no tool. |
| Output     | Reply text streams to the caller. It is untrusted model output: shown to Andy, never logged, never written to a repo without Andy's own step (for the brief: Use this draft, then propose).                                                                                                                                              |
| Fallbacks  | No server-side model fallback on a refusal: a fallback model's price isn't in the ledger. A refused turn ends with `stop: refused`.                                                                                                                                                                                                      |

### Consequences

- Good: replies start in seconds; each turn's cost is capped and visible as a run; nothing new runs on our network for fetched pages.
- Bad: a new outbound dependency and credential on the control plane; pay-per-use spend (about $0.05 to $0.25 a turn on Opus) under the existing caps.
- Bad: a chat turn can't read the repo the way the agent task does; the agent task stays for that (and as the fallback when chat is off).
- Risk: R-AI-423.
