import { WorkTrackerError } from "@andy/contracts";
import { DomainError } from "@andy/domain";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";

/**
 * A chat turn answered as server-sent events (AI-421, AI-432): each event from the turn as it
 * comes, then one `result`, or one `error` when the turn throws. A domain refusal's message is
 * ours to show; anything else stays in the log.
 */
export function streamChatTurn<TEvent, TResult>(
  c: Context,
  component: string,
  turn: (onEvent: (event: TEvent) => void) => Promise<TResult>,
): Response {
  return streamSSE(c, async (stream) => {
    const send = (event: unknown) =>
      stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {});
    let sending = Promise.resolve();
    try {
      const result = await turn((event) => {
        sending = sending.then(() => send(event));
      });
      await sending;
      await send({ type: "result", result });
    } catch (err) {
      await sending;
      const known = err instanceof DomainError || err instanceof WorkTrackerError;
      if (!known) {
        console.log(
          JSON.stringify({
            severity: "ERROR",
            message: `${component} turn broke`,
            component,
            error: String(err),
          }),
        );
      }
      await send({ type: "error", error: known ? err.message : "the chat turn broke" });
    }
  });
}
