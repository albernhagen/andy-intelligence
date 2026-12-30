# Runbook: Claude chat (turn it on)

Chat turns call the Claude API from the control plane (AI-423, ADR-0171). Off until every step is done. Then the chat on the Product and Architecture pages, Plan this change and a ticket's refine chat (AI-436) chat with Claude; while it's off, each says why and offers the way without chat. Covers AI-267: M10.16: Claude API key and workspace spend limit.

| #   | Where                              | Do                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Your Mac, `infra/control-plane`    | `terraform plan` then `apply`: 2 to add (secret `claude-api-key`, the runtime's `secretAccessor` on it), 0 to change, 0 to destroy. After AI-421: 1 more to change, the service's request timeout 60s → 240s, so a streamed chat turn can finish.                                                                                                                                                         |
| 2   | console.anthropic.com              | Create a workspace (e.g. `andy-intelligence`), set its monthly spend limit at or below the global monthly cap ($50), and create an API key in it.                                                                                                                                                                                                                                                         |
| 3   | Your Mac                           | `printf %s "<key>" \| gcloud secrets versions add claude-api-key --data-file=-` (never paste the key into chat, a file or the repo). No redeploy: it is read per turn.                                                                                                                                                                                                                                    |
| 4   | Web app, project settings → Models | Turn on the **Claude API** provider for the project (project AI has it on always; Settings → Default models sets the default for projects without their own routing). Each chat uses its step's tier (for example `refine-chat`): the model of that tier's first Claude route: strong is the newest Opus by default, fast the newest Sonnet; set a tier's route to `fable` for the newest Fable (AI-471). |

## Pay for API chat from your plan's credits

Max, Ultra and Team plans include monthly API credits ([Anthropic's article](https://support.claude.com/en/articles/17154008)). At [claude.ai Settings → Billing](https://claude.ai/settings/billing), "API credits" → "Link organization", and pick the Console organization that owns the key in `claude-api-key`. One organization per plan; you can't change it yourself afterwards. Leave auto-reload off for a hard stop when the credits run out.

## Replace the key (it's expiring, or you rotate it)

Chat reads the key from the Secret Manager secret `claude-api-key` on every turn, so a swap needs no deploy. If the key expires first, chat turns itself off and each screen says why; builds keep running (they use the Claude token, not this key).

1. [Console → API keys](https://console.anthropic.com/settings/keys): create a key in the same workspace as the old one (keep its spend limit). Copy it.
2. [Secret `claude-api-key`](https://console.cloud.google.com/security/secret-manager/secret/claude-api-key/versions?project=andy-intelligence-512400) → **New version** → paste the key → **Add new version**.
3. Send a chat message (for example a ticket's refine chat). It should answer.
4. On the same secret page, disable the old version (⋮ → **Disable**).
5. Send another chat message. It answers on the new key, so the swap worked. Then delete the old key in the Console.

**Turn chat off:** switch the Claude API provider off in routing (instant), or disable the secret version.

**Check spend:** each turn is a run (for example `refine-chat`) with its cost; Settings → Spend shows totals against the caps.
