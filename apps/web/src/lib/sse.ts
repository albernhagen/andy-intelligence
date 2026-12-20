/**
 * A chat turn's stream (AI-421, AI-432): chat routes such as `POST …/plan/chat` and `POST …/ask`
 * answer with server-sent events, each `data` line one JSON event of that chat's stream schema.
 * EventSource can't POST or send the bearer token, so the page reads the body itself and splits
 * it here.
 */

/** A stream's event schema: anything with Zod's `safeParse`. */
interface EventSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/**
 * The complete events in `buffer` and the unfinished rest. Events end at a blank line; only
 * `data:` lines are read; one that isn't a valid event is skipped.
 */
export function parseSse<T>(buffer: string, schema: EventSchema<T>): { events: T[]; rest: string } {
  const normalized = buffer.replace(/\r\n?/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: T[] = [];
  for (const block of blocks) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const parsed = schema.safeParse(JSON.parse(data));
      if (parsed.success) events.push(parsed.data);
    } catch {
      // Not JSON: skipped.
    }
  }
  return { events, rest };
}

/** Reads a stream of server-sent events to its end, calling `onEvent` for each. */
export async function readSse<T>(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: T) => void,
  schema: EventSchema<T>,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
    const { events, rest } = parseSse(buffer, schema);
    buffer = rest;
    events.forEach(onEvent);
    if (done) return;
  }
}
