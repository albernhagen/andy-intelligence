import { describe, expect, it } from "vitest";
import type { FakeChatAnswer } from "../fakes/chat-model";
import type { ChatEvent, ChatModel, ChatTurnRequest } from "../ports/chat-model";

/**
 * A chat model whose provider gives `answer` (null: no credential configured), and how many
 * turns reached the provider (AI-461: the second real adapter, so the port has a shared suite).
 */
export interface ChatModelHarness {
  model: ChatModel;
  delivered: () => number;
}

/**
 * What every `ChatModel` does, whatever sits behind it. Turns here name no web hosts.
 * @public Used by @andy/api through `exports.gen.ts`, which knip doesn't follow.
 */
export function chatModelContract(
  name: string,
  make: (answer: FakeChatAnswer | null) => Promise<ChatModelHarness>,
): void {
  describe(`ChatModel contract: ${name}`, () => {
    const request: ChatTurnRequest = {
      model: "test-model",
      system: "You help draft a brief.",
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello." },
        { role: "user", content: "Say ok." },
      ],
      maxOutputTokens: 100,
      fetchHosts: [],
      maxFetches: 0,
    };
    const usage = {
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 4,
      cacheWriteTokens: 5,
      fetches: 0,
    };
    const outputTool = {
      name: "propose_draft",
      description: "Hands back the draft.",
      inputSchema: { type: "object", properties: { title: { type: "string" } } },
    };
    const turn = async (h: ChatModelHarness, r: ChatTurnRequest = request) => {
      const events: ChatEvent[] = [];
      const result = await h.model.turn(r, (e) => events.push(e));
      const text = events.map((e) => (e.type === "text" ? e.text : "")).join("");
      return { result, text };
    };

    it("GivenTheProviderAnswers_WhenATurnRuns_ThenTheTextStreamsAndReturnsWithUsage", async () => {
      const h = await make({ chunks: ["Hel", "lo"], usage });
      expect(await h.model.available()).toBe(true);
      const { result, text } = await turn(h);
      expect(result).toEqual({
        outcome: "ok",
        text: "Hello",
        stop: "end",
        usage,
        toolInput: null,
      });
      expect(text).toBe("Hello");
      expect(h.delivered()).toBe(1);
    });

    it("GivenTheProviderReportsNoUsage_WhenATurnRuns_ThenUsageIsNull", async () => {
      const h = await make({ chunks: ["ok"], usage: null });
      expect((await turn(h)).result).toMatchObject({ outcome: "ok", text: "ok", usage: null });
    });

    it("GivenTheOutputCapCutsTheReply_WhenATurnRuns_ThenStopIsMaxTokens", async () => {
      const h = await make({ chunks: ["cut"], usage, stop: "max_tokens" });
      expect((await turn(h)).result).toMatchObject({ outcome: "ok", stop: "max_tokens" });
    });

    it("GivenAnOutputToolTheModelCalls_WhenATurnRuns_ThenItsInputReturnsWithTheText", async () => {
      const h = await make({ chunks: ["Done", "."], usage, toolInput: { title: "T" } });
      const { result, text } = await turn(h, { ...request, outputTool });
      expect(result).toMatchObject({ outcome: "ok", text: "Done.", toolInput: { title: "T" } });
      expect(text).toBe("Done.");
    });

    it("GivenAnOutputToolTheModelSkips_WhenATurnRuns_ThenToolInputIsNull", async () => {
      const h = await make({ chunks: ["Not yet."], usage });
      const { result } = await turn(h, { ...request, outputTool });
      expect(result).toMatchObject({ outcome: "ok", text: "Not yet.", toolInput: null });
    });

    it.each([401, 429])(
      "GivenTheProviderRejectsWith%i_WhenATurnRuns_ThenAnUnbilledErrorAfterOneCall",
      async (status) => {
        const h = await make({ status });
        const { result, text } = await turn(h);
        expect(result).toMatchObject({ outcome: "error", status, billed: false });
        expect(text).toBe("");
        expect(h.delivered()).toBe(1);
      },
    );

    it("GivenNoCredential_WhenATurnRuns_ThenOffAndNothingIsSent", async () => {
      const h = await make(null);
      expect(await h.model.available()).toBe(false);
      expect((await turn(h)).result).toEqual({ outcome: "off" });
      expect(h.delivered()).toBe(0);
    });

    it.each([
      ["no model", { ...request, model: " " }],
      ["no system prompt", { ...request, system: "" }],
      ["no messages", { ...request, messages: [] }],
      ["an output cap over the maximum", { ...request, maxOutputTokens: 1_000_000 }],
      ["an assistant message last", { ...request, messages: request.messages.slice(0, 2) }],
      ["a badly named output tool", { ...request, outputTool: { ...outputTool, name: "No!" } }],
    ])("GivenARequestWith%s_WhenATurnRuns_ThenAnUnbilledErrorAndNothingIsSent", async (_, bad) => {
      const h = await make({ chunks: ["ok"], usage });
      expect((await turn(h, bad)).result).toMatchObject({
        outcome: "error",
        status: null,
        billed: false,
      });
      expect(h.delivered()).toBe(0);
    });
  });
}
