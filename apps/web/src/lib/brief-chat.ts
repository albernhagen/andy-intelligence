import { BriefChatStreamEvent } from "@andy/contracts";

/**
 * The brief chat's stream (AI-421): `POST …/brief/chat` answers with server-sent events, each
 * `data` line one JSON `BriefChatStreamEvent`. EventSource can't POST or send the bearer token,
 * so the page reads the body itself and splits it here.
 */

/**
 * The complete events in `buffer` and the unfinished rest. Events end at a blank line; only
 * `data:` lines are read; one that isn't a valid event is skipped.
 */
export function parseSse(buffer: string): { events: BriefChatStreamEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n?/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: BriefChatStreamEvent[] = [];
  for (const block of blocks) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const parsed = BriefChatStreamEvent.safeParse(JSON.parse(data));
      if (parsed.success) events.push(parsed.data);
    } catch {
      // Not JSON: skipped.
    }
  }
  return { events, rest };
}

/** Reads a stream of server-sent events to its end, calling `onEvent` for each. */
export async function readSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: BriefChatStreamEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
    const { events, rest } = parseSse(buffer);
    buffer = rest;
    events.forEach(onEvent);
    if (done) return;
  }
}

/** A fetched page as the chat shows it: its host, or the URL when it has none. */
export function fetchLabel(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url || "a page";
  }
}
