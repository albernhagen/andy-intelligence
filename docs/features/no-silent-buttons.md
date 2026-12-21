# No silent buttons

Every click in the web app shows something (AI-449). Three parts:

- **A write in flight:** a thin bar along the top of the window until it settles.
- **A write that fails:** the screen's own error line, as before; when the screen shows none, a red toast, "That didn't work", with the API's message. Each new failure enters as a new line, so a save refused twice with the same words still shows the second refusal (AI-613).
- **A check on every PR:** the `ui-screenshots` job clicks every enabled button on every screen (desktop width, writes refused) and fails, naming the button, when a click changes nothing on the page. A click is silent only once the app has settled: no request or write in flight, the failed-write toast decided, and two rendered frames with no change (AI-599); it never decides by a time window. Writes are refused inside the page with no network hop, so every click meets the case where a save fails at once (AI-613). It covers buttons visible when the screen opens, not ones inside a closed menu or dialog.

**How it works:** the web app shows a top bar while a write is in flight and a toast when a failed write shows no error, through `makeQueryClient`. The `ui-screenshots` CI job clicks every button and fails when one changes nothing.

**How to use:** nothing to turn on. When the check names a button, make its click show something (a state, a line of text, a toast). If doing nothing is right (a drag handle), add it to `ALLOWED` in [`apps/web/e2e/silent-buttons.spec.ts`](../../apps/web/e2e/silent-buttons.spec.ts) with the reason. New code gets the failed-write toast by using `makeQueryClient` (`apps/web/src/lib/query-client.ts`), which the app already does. No MCP side: this is about the web's own controls.
