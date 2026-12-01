# Runbook: Claude chat (turn it on)

Chat turns call the Claude API from the control plane (AI-423, ADR-0171). Off until every step is done. Then the brief step (AI-421), the plan step (AI-432), the board's Ideate form (AI-433) and a milestone's interview (AI-434) chat with Claude; while it's off, each says why and offers the way without chat. Covers AI-267: M10.16: Claude API key and workspace spend limit.

| #   | Where                               | Do                                                                                                                                                                                                                                                                                                          |
| --- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Your Mac, `infra/control-plane`     | `terraform plan` then `apply`: 2 to add (secret `claude-api-key`, the runtime's `secretAccessor` on it), 0 to change, 0 to destroy. After AI-421: 1 more to change, the service's request timeout 60s → 240s, so a streamed chat turn can finish.                                                           |
| 2   | console.anthropic.com               | Create a workspace (e.g. `andy-intelligence`), set its monthly spend limit at or below the global monthly cap ($50), and create an API key in it.                                                                                                                                                           |
| 3   | Your Mac                            | `printf %s "<key>" \| gcloud secrets versions add claude-api-key --data-file=-` (never paste the key into chat, a file or the repo). No redeploy: it is read per turn.                                                                                                                                      |
| 4   | Web app, project settings → Routing | Turn on the **Claude API** provider for the project (project AI has it on always; Settings → Models sets the default for projects without their own routing). Each chat uses its step's tier (`brief-chat`, `plan-chat`, `ideate-chat`, `milestone-chat`): strong (Opus 5.5, default) or fast (Sonnet 5.5). |

**Turn it off:** switch the Claude API provider off in routing (instant), or disable the secret version.

**Check spend:** each turn is a `brief-chat`, `plan-chat`, `ideate-chat` or `milestone-chat` run with its cost; Settings → Spend shows totals against the caps.
