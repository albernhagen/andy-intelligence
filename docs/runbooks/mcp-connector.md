# Runbook: connect Claude to the MCP endpoint

How Andy turns on `/mcp` and adds it to Claude desktop as a custom connector (ADR-0039: MCP OAuth facade). Done once; repeat section 3 on a new device or after revoking.

## 1. Apply Terraform (`infra/control-plane`)

Adds the `PUBLIC_URL` env var (turns MCP on) and a Firestore TTL policy for `oauthGrants`.

```sh
cd infra/control-plane
terraform plan -out=cp.tfplan   # expect: 1 to add, 1 to change, 0 to destroy
terraform apply cp.tfplan
```

- Add: `google_firestore_field.oauth_grant_ttl`. TTL policies can take a few minutes to become active.
- Change: `google_cloud_run_v2_service.control_plane` (new env var → new revision with the current image).

Apply before or after the code deploys: MCP turns on once both are done. Afterwards the CI `plan` job shows "No changes".

## 1b. Run the Firestore adapter suite (needs Java)

CI runs this suite when the adapter changes (`firestore-suite`, ADR-0048). To run it locally you need Java 21+ on `PATH`: `brew install openjdk`, then add `export PATH="/opt/homebrew/opt/openjdk/bin:$PATH"` to `~/.zshrc`.

```sh
pnpm test:firestore
```

## 2. Check the endpoint

Use the `service_url` output (`https://ai.andybernhagen.com`, ADR-0044: Custom domain before M6). The `run.app` URLs fail: they aren't the OAuth issuer or a sign-in domain.

```sh
URL=$(terraform output -raw service_url)
curl -s "$URL/.well-known/oauth-protected-resource/mcp"   # resource = $URL/mcp
curl -si -X POST "$URL/mcp" | grep -i www-authenticate     # 401 + resource_metadata
```

## 3. Add the connector in Claude desktop

1. Settings → Connectors → Add custom connector. Name: `andy-intelligence`. URL: `<service_url>/mcp`. Leave the advanced OAuth fields empty.
2. Connect. A browser tab opens on `/oauth/consent`: sign in with Google, then **Approve**. The tab returns to Claude.
3. In a chat: "call the andy-intelligence status tool". Expect `signedInAs: <your email>` and your projects. (M1.1 used a `ping` tool; M1.4: MCP core tools replaced it.)

## 4. Negative check (allow-list)

Repeat section 3 signed in to a Google account **not** on the allow-list (or sign out on the consent page first): Approve shows "is not allowed to use this control plane" and no code is issued. Cloud Logging shows no `oauth approve: code issued` line for it.

## 4b. Core tools (M1.4: MCP core tools Done when)

After the M1.4 deploy, in a Claude desktop chat (reconnect the connector if Claude still lists `ping`). Each step should match what the UI shows for the same ticket.

1. "Create a ticket in project AI titled 'MCP smoke test' with body 'check MCP tools'." Expect a new key (e.g. `AI-7`), stage `backlog`, and DoR gaps (acceptance criteria, size, tier).
2. In the UI, open that ticket → **Ask a question…** → "Kanban or list?".
3. "What needs me?" (`list_needs_me`). Expect the question with the ticket key and the ticket flagged. It leads with `decisions` (AI-1052): `shown`, the inbox page's ranked decisions in the same order (each with its `id`, `count` of rows and `rowIds`), and `more`, how many are left out; the old `summary` lines are gone.
4. "Answer it: Kanban." (`answer_question`). Expect `answeredVia: mcp`; the UI's inbox no longer shows it and the ticket's history shows the answer.
5. "Status of AI-7." Expect stage, DoR gaps (no open question any more), and recent history. "Status" with no ticket shows ticket counts per stage.
6. Error path: "Status of AI-9999." Expect `ticket not found`.
7. Move or delete the smoke-test ticket in the UI (e.g. force-move to `done` with reason "smoke test").

## 4c. Ticket moves (AI-14: Tickets move on PR events)

After the deploy, reconnect the connector so Claude lists `move_ticket`.

1. Create a smoke-test task and force-move it to `ready` in the UI (reason "smoke test"); say its key is `AI-50`.
2. "Move AI-50 to in_progress." (`move_ticket`). Expect stage `in_progress`; the history shows an unforced move by `andy`.
3. "Move AI-50 to done." Expect a tool error (forward is one step at a time) and no change.
4. Open a draft PR on a branch named `AI-50-smoke` (or with `https://ai.andybernhagen.com/p/ai/t/AI-50` as the description's first line; leading HTML comments and a `_Requested by …_` line don't count), then mark it ready for review. Expect `pr_linked` in the history, then stage `ready_for_review` by `system`. Cloud Logging: `webhook ticket update`.
5. Close the PR without merging. Expect stage `in_progress` and the ticket in the Needs-you inbox.
6. Force-move the ticket to `done` in the UI and delete the branch.

A move that failed shows as `webhook ticket update failed` (severity ERROR) in Cloud Logging; move that ticket by hand in the UI.

## 5. Revoke

- One person: remove the email from `allowed_emails` and apply; every token stops working on the next request.
- All tokens: delete the `oauthGrants` collection in the Firestore console. Claude asks to reconnect.
- Confirm nothing survived: wait about 10 seconds, reload `oauthGrants` and delete any document that appeared. A refresh already in flight when you deleted can still write a new access token (1 h) and, in a token's last 7 days, a new refresh token (AI-211: MCP OAuth: revoke a stolen token's chains together). Empty on the second look means revoked.

## Troubleshooting

| Symptom                                            | Look at                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude says the server has no auth / can't connect | Step 2; `PUBLIC_URL` must equal the URL entered in Claude (same host, no trailing slash).                                                                                                                                                                                                                                                                                                                                                                                                     |
| `/oauth/authorize` shows `invalid_client`          | Cloud Logging `component="mcp-oauth"`: Claude's `client_id` host isn't `claude.ai`/`claude.com`, or it used DCR. Record it in the build log.                                                                                                                                                                                                                                                                                                                                                  |
| Popup blocked on the consent page                  | Allow popups for `ai.andybernhagen.com`; sign-in uses the same Firebase popup as the UI.                                                                                                                                                                                                                                                                                                                                                                                                      |
| Claude asks to sign in again often                 | Cloud Logging `component="mcp-oauth"`. `oauth refresh refused`: its `reason` and `tokenAgeS` say why; `unknown_or_expired` with no age means the token passed its 30-day limit, was revoked or was never issued (ADR-0158: Rotate MCP refresh tokens only near expiry). `oauth request rate limited` or `mcp request rate limited` (logged once a minute per instance; the Cloud Run request log counts every `429`): the lookup cap, 120 a minute per instance (ADR-0039: MCP OAuth facade). |
