# Threat model: Web Push

Push subscriptions for the installed web app (M7: Mobile, ADR-0052). Risk: [R-AI-177](risks/R-AI-177.md). PRs that change this area update this file. Built: storage (AI-177: M7.7: PushSubscriptionStore port), the sender (AI-178: M7.9: web-push sender, `apps/api/src/push-sender.ts`), and turning push on from Settings → Notifications with a test push (AI-792, `apps/api/src/push.ts`). Needs-you pushes go through the sender since AI-793 (`packages/domain/src/push-notices.ts`). Push is off until both VAPID keys are set.

## Credentials stored

| What                                      | Grants                                                                                              | Where                                                                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Subscription endpoint + `p256dh` + `auth` | With the VAPID private key (AI-792), send an encrypted push to that one device. Without it: nothing | Firestore `pushSubscriptions/{sha256(endpoint)}`, server-only: rules deny every client read and write; runtime SA only |
| Push settings, send counts                | None (quiet hours, categories, cap counters)                                                        | Firestore `pushSettings/{uid}`, `pushSendStates/{uid}`, server-only                                                    |

Never logged, never in a notice or the UI: the endpoint and keys stay in the store and the sender (AI-178: M7.9).

## Outbound requests (AI-178)

The sender POSTs to each subscription's `endpoint`, a URL the client chose. Unchecked, a stored endpoint could aim signed requests at an internal host (SSRF).

- **Host allow-list in the sender:** only `fcm.googleapis.com`, `push.apple.com`, `push.services.mozilla.com`, `notify.windows.com` and their subdomains, https on the default port, no credentials in the URL (`isPushServiceEndpoint`, `packages/contracts`). Anything else is refused before any work. The subscribe route (AI-792) checks the same list before storing.
- **No redirects** (`redirect: "error"`), so an allowed host can't bounce the request elsewhere.
- **Caps (ADR-0028):** 10 s timeout, payload ≤ 3072 bytes, TTL ≤ 1 day, ≤ 60 sends per instance per hour.
- **Logs:** the push service's host and status only; the endpoint path identifies a device and is never logged.
- **Payload:** encrypted per subscription (aes128gcm); content rules (no agent text) are M7.8: Push policy's.
- **VAPID key:** signs every request; a leaked key alone reaches no device (a push also needs a stored subscription). Read from env `VAPID_PRIVATE_KEY`; see below.

## Subscribe and test routes (AI-792)

All under `/api`, so signed-in and allow-listed (401 or 403 otherwise), cross-project (no project in the path; listed in `CROSS_PROJECT_ROUTES`).

| Route                        | Does                                                                                                             | Bounds                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/push`              | Whether push is configured, the VAPID public key, how many devices the caller holds                              | Reads the caller's own subscriptions only (≤ 10)                                                                                                                                                                                                                                                                                        |
| `POST /api/push/subscribe`   | Stores this device for the caller and sends it the test push                                                     | Body is `endpoint` + `keys` only (strict: any other field is 400); owner is the session's uid, never the body; an endpoint another user holds moves only when the keys match too (the same browser after another sign-in), else 409; endpoint off the push-service list is 400; 409 while push is off; test counts toward the cap below |
| `POST /api/push/unsubscribe` | Deletes the caller's device with that endpoint                                                                   | Deletes only an endpoint the caller holds; another user's stays                                                                                                                                                                                                                                                                         |
| `POST /api/push/test`        | Sends the fixed test notice to each of the caller's devices; deletes any the push service answers 404 or 410 for | 5 an hour per user per instance (ADR-0028), on top of the sender's 60 an hour; 409 with no device or while push is off                                                                                                                                                                                                                  |

The test notice is fixed text and a link to Settings → Notifications on the public URL, in Declarative Web Push form (`web_push: 8030`); no agent-written text (ADR-0052). `sw.js` shows the same fields where the browser lacks Declarative Web Push, and opens only same-origin links.

## VAPID key (AI-792)

| Part        | Where                                                                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Private key | Secret Manager `vapid-private-key`; Andy adds the version by hand; the runtime has `secretAccessor` on this secret only; env `VAPID_PRIVATE_KEY`; never in the repo, state or CI |
| Public key  | Terraform variable `vapid_public_key` (empty: push off), env `VAPID_PUBLIC_KEY`, public by design (every subscribing browser gets it); shown unmasked in deploy logs             |

Rotation and revocation: [runbook push-notifications.md](../runbooks/push-notifications.md). A new key pair ends every existing subscription (browsers bind a subscription to the public key), so each device turns notifications on again.

## Needs-you pushes (AI-793)

Pushed when an agent or the system flags a ticket (the tracker hook skips the owner's own writes), or an epic's breakdown waits.

- **Content:** built only from the ticket key, the project key (both checked against their formats) and a fixed phrase per kind (`buildPushPayload`). The kind is read from the reason's `cause` enum or open questions' count, never from a note, a question's text, a title or run output. The link is the ticket's path on the app's own origin (`sameOriginLink`).
- **Recipients:** every stored subscription (`listAll`, at most 50), grouped by uid; every allow-listed signed-in user is an owner today. Each uid's own settings and caps apply.
- **Caps (ADR-0028):** 6 an hour and 30 a day per user, then one overflow push per window (`takePushSlot` inside `updateSendState`, a transaction); the sender's 60 an hour per instance stays on top.
- **Failure:** never throws into the ticket write; a 404/410 deletes the subscription; any other failure is logged and the per-item email goes instead.
- **Grouping (AI-1363):** items wait 10 minutes on the user's send state (ids only, at most 50), then one push with a count and fixed words, linked to the inbox (`buildGroupPayload`). The check runs on the invoker-only email flush path. A blocking-all-work ticket pushes at once: key and a fixed phrase.
- **Blocker rows (AI-1368):** the blocker sweep (`CriticalNotices`, on the same invoker-only flush path) pushes each new held-repo, quota-pause or stalled-project row once. The title and body are a fixed phrase and the project key (none for the quota pause); the row's title, detail, repo name and ticket keys never reach them. The link is `/all/inbox?item=<row id>` on the app's origin, never the row's GitHub checks URL; the id, a repo name for a held repo, sits URL-encoded in that link only. Same caps and settings as other pushes; a failed push never stops the email.
