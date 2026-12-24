# Phone notifications

Push notifications on Andy's phone from the installed web app (AI-792, ADR-0052). This first slice turns push on for a device and sends a test; notices for questions and plans come with AI-192: M7.13: Push notices.

**How it works:** Settings → Phone and email asks the browser for permission, subscribes this device to its push service with the control plane's VAPID public key, and stores the subscription for the signed-in user (`POST /api/push/subscribe`). The API sends a test push at once. The payload is Declarative Web Push (Safari shows it without the service worker); `sw.js` shows the same fields elsewhere. A device the push service reports gone (404/410) is deleted. Off until the VAPID keys are set: the section says so and links the runbook.

**How to use:** On iPhone, add the app to the Home Screen and open it from there; then Settings → Phone and email → **Turn on notifications**, **Send test notification** (5 an hour), **Turn off**. Setup, rotation: runbook [`push-notifications.md`](../runbooks/push-notifications.md). Security: [`docs/security/push.md`](../security/push.md). No MCP tool: subscribing is a permission prompt on the device itself.
