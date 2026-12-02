# Runbook: Claude chat (turn it on)

Chat turns call the Claude API from the control plane (AI-423, ADR-0171). Off until every step is done. Then the brief step (AI-421), the plan step (AI-432), the board's Ideate form (AI-433), a milestone's interview (AI-434) and a ticket's refine chat (AI-436) chat with Claude; while it's off, each says why and offers the way without chat. Covers AI-267: M10.16: Claude API key and workspace spend limit.

| #   | Where                               | Do                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Your Mac, `infra/control-plane`     | `terraform plan` then `apply`: 2 to add (secret `claude-api-key`, the runtime's `secretAccessor` on it), 0 to change, 0 to destroy. After AI-421: 1 more to change, the service's request timeout 60s → 240s, so a streamed chat turn can finish.                                                                                                                                                                            |
| 2   | console.anthropic.com               | Create a workspace (e.g. `andy-intelligence`), set its monthly spend limit at or below the global monthly cap ($50), and create an API key in it.                                                                                                                                                                                                                                                                            |
| 3   | Your Mac                            | `printf %s "<key>" \| gcloud secrets versions add claude-api-key --data-file=-` (never paste the key into chat, a file or the repo). No redeploy: it is read per turn.                                                                                                                                                                                                                                                       |
| 4   | Web app, project settings → Routing | Turn on the **Claude API** provider for the project (project AI has it on always; Settings → Models sets the default for projects without their own routing). Each chat uses its step's tier (`brief-chat`, `plan-chat`, `ideate-chat`, `milestone-chat`, `refine-chat`): the model of that tier's first Claude route: strong is Opus 5.5 by default, fast Sonnet 5.5; set a tier's route to `fable` for Fable 5.2 (AI-471). |

## Use your Claude subscription for chat (AI-461, ADR-0185)

Optional, and off by default. Andy's choice (2026-12-01): chat runs on the plan's API credits (next section); this route is a backup, to turn on only if those credits run out, and never with a second user of chat (that would break Anthropic's terms). Until you turn it on, none of the steps below are needed. With it on, chat turns try your subscription first and use the API key when they can't (no token, a limit, an error before any text, or a turn that reads web pages). Read the risk first: [R-AI-461](../security/risks/R-AI-461.md).

| #   | Where                               | Do                                                                                                                                                                                                             |
| --- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Your Mac, `infra/control-plane`     | `terraform plan` then `apply`: 2 to add (secret `claude-subscription-token`, the runtime's `secretAccessor` on it), 1 to change (service memory 512Mi → 1Gi), 0 to destroy.                                    |
| 2   | Deploy                              | Merge the PR; the deploy builds the image with the Claude Code CLI in it.                                                                                                                                      |
| 3   | Your Mac                            | `claude setup-token`, then `printf %s "<token>" \| gcloud secrets versions add claude-subscription-token --data-file=-`. Make a token just for this (not the one in repo secrets), so you can revoke it alone. |
| 4   | Web app, project settings → Routing | Under **Claude subscription**, turn on **Use for interactive chat** and save. Over MCP: `set_provider_routing` with `chat: true` on `claude-sub`.                                                              |

**Check it:** send a chat message; the turn's task shows provider `claude-sub` and an estimated cost. A failed subscription task followed by a `claude-api` one means it fell back; the first one's error says why.

**Turn it off:** switch **Use for interactive chat** off (instant), or disable the secret version. Revoke the token in claude.ai settings if it may have leaked.

## Pay for API chat from your plan's credits

Max, Ultra and Team plans include monthly API credits ([Anthropic's article](https://support.claude.com/en/articles/17154008)). At [claude.ai Settings → Billing](https://claude.ai/settings/billing), "API credits" → "Link organization", and pick the Console organization that owns the key in `claude-api-key`. One organization per plan; you can't change it yourself afterwards. Leave auto-reload off for a hard stop when the credits run out.

**Turn chat off:** switch the Claude API provider off in routing (instant), or disable the secret version.

**Check spend:** each turn is a `brief-chat`, `plan-chat`, `ideate-chat`, `milestone-chat` or `refine-chat` run with its cost; Settings → Spend shows totals against the caps.
