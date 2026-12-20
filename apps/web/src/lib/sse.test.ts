import { describe, expect, it } from "vitest";
import { SectionChatStreamEvent as Event } from "@andy/contracts";
import { parseSse, readSse } from "./sse";

/** AI-421: reading a chat turn's server-sent events. */

describe("parseSse", () => {
  it("GivenCompleteAndPartialEvents_ThenCompleteOnesParseAndTheRestWaits", () => {
    const { events, rest } = parseSse(
      'data: {"type":"text","text":"Hi"}\n\ndata: {"type":"fetch","url":"https://a.com","ok":true}\r\n\r\ndata: {"type":"te',
      Event,
    );
    expect(events).toEqual([
      { type: "text", text: "Hi" },
      { type: "fetch", url: "https://a.com", ok: true },
    ]);
    expect(rest).toBe('data: {"type":"te');
  });

  it("GivenJunkOrUnknownEvents_ThenThey'reSkipped", () => {
    const { events } = parseSse(
      'event: x\ndata: nope\n\ndata: {"type":"other"}\n\n: ping\n\n',
      Event,
    );
    expect(events).toEqual([]);
  });

  it("GivenAStreamSplitMidEvent_WhenRead_ThenEveryEventArrivesOnce", async () => {
    const text = 'data: {"type":"text","text":"a"}\n\ndata: {"type":"error","error":"busy"}';
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 10));
        c.enqueue(bytes.slice(10));
        c.close();
      },
    });
    const seen: unknown[] = [];
    await readSse(body, (e) => seen.push(e), Event);
    expect(seen).toEqual([
      { type: "text", text: "a" },
      { type: "error", error: "busy" },
    ]);
  });
});
