import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEvent, ChatTurnRequest, FakeChatAnswer } from "@andy/contracts";
import { chatModelContract } from "@andy/contracts/testing";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_CLI_PROCESSES,
  ClaudeCliChatModel,
  cliArgs,
  cliEnv,
  cliOutputSchema,
  cliPrompt,
  cliSystemPrompt,
  cliUsageOf,
  redactedTail,
} from "./claude-cli-chat";

/**
 * AI-461: the Claude subscription adapter, on a stand-in for `claude -p` (a small script that
 * prints the CLI's stream-json lines). No model call, no network, no real token.
 */

const TOKEN = "sk-ant-oat01-not-a-real-token";

/** The stand-in: records each call beside itself, then prints what `config.json` says. */
const STUB = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
const here = dirname(process.argv[1]);
const config = JSON.parse(readFileSync(join(here, "config.json"), "utf8"));
const args = process.argv.slice(2);
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const at = args.indexOf("--system-prompt-file");
appendFileSync(join(here, "calls.jsonl"), JSON.stringify({
  args, stdin, cwd: process.cwd(), env: process.env,
  system: at === -1 ? null : readFileSync(args[at + 1], "utf8"),
}) + "\\n");
if (config.stderr) process.stderr.write(config.stderr);
if (config.hangMs) await new Promise((r) => setTimeout(r, config.hangMs));
for (const line of config.lines ?? []) {
  process.stdout.write((typeof line === "string" ? line : JSON.stringify(line)) + "\\n");
}
if (config.flood) await new Promise((r) => process.stdout.write("x".repeat(config.flood), r));
process.exit(config.exit ?? 0);
`;

const roots: string[] = [];
afterAll(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

interface Stub {
  dir: string;
  bin: string;
  work: string;
  calls: () => {
    args: string[];
    stdin: string;
    cwd: string;
    env: Record<string, string>;
    system: string | null;
  }[];
}

function stub(config: object): Stub {
  // Resolved: on macOS the temp folder is a symlink, and the stand-in reports its real cwd.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "stub-claude-")));
  roots.push(dir);
  const bin = join(dir, "claude.mjs");
  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  const work = join(dir, "work");
  mkdtempSync(work);
  const made = readdirSync(dir).find((n) => n.startsWith("work"))!;
  return {
    dir,
    bin,
    work: join(dir, made),
    calls: () => {
      const file = join(dir, "calls.jsonl");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
    },
  };
}

const delta = (d: object) => ({
  type: "stream_event",
  event: { type: "content_block_delta", index: 0, delta: d },
});
const blockStart = (block: object) => ({
  type: "stream_event",
  event: { type: "content_block_start", index: 0, content_block: block },
});
const cliUsage = {
  input_tokens: 12,
  output_tokens: 3,
  cache_read_input_tokens: 4,
  cache_creation_input_tokens: 5,
};
const success = (extra: object = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  stop_reason: "end_turn",
  usage: cliUsage,
  ...extra,
});

/** The CLI's lines for a fake answer: text deltas, or the reply inside a structured-output call. */
function linesFor(answer: Extract<FakeChatAnswer, { chunks: string[] }>, structured: boolean) {
  const text = answer.chunks.join("");
  const usage = answer.usage && {
    input_tokens: answer.usage.inputTokens,
    output_tokens: answer.usage.outputTokens,
    cache_read_input_tokens: answer.usage.cacheReadTokens,
    cache_creation_input_tokens: answer.usage.cacheWriteTokens,
  };
  const stop_reason = answer.stop === "max_tokens" ? "max_tokens" : "end_turn";
  if (!structured) {
    return [
      { type: "system", subtype: "init" },
      blockStart({ type: "text", text: "" }),
      ...answer.chunks.map((c) => delta({ type: "text_delta", text: c })),
      { type: "assistant", message: { content: [{ type: "text", text }] } },
      success({ result: text, usage, stop_reason }),
    ];
  }
  const output = { reply: text, propose_draft: answer.toolInput ?? null };
  const json = JSON.stringify(output);
  const pieces = json.match(/.{1,7}/gs) ?? [];
  return [
    blockStart({ type: "tool_use", name: "StructuredOutput", input: {} }),
    ...pieces.map((p) => delta({ type: "input_json_delta", partial_json: p })),
    success({ result: json, structured_output: output, usage, stop_reason }),
  ];
}

const model = (s: Stub, patch: object = {}) =>
  new ClaudeCliChatModel({ readToken: async () => TOKEN, bin: s.bin, workRoot: s.work, ...patch });

const request: ChatTurnRequest = {
  model: "claude-opus-5-5",
  system: "You help draft a brief.",
  messages: [
    { role: "user", content: "First idea" },
    { role: "assistant", content: "Tell me more." },
    { role: "user", content: "It is a tea shop." },
  ],
  maxOutputTokens: 2_000,
  fetchHosts: [],
  maxFetches: 0,
};
const outputTool = {
  name: "propose_draft",
  description: "Hands back the draft.",
  inputSchema: { type: "object", properties: { title: { type: "string" } } },
};

chatModelContract("Claude CLI against a stand-in binary", async (answer) => {
  // The suite's requests decide plain or structured, so the stand-in is told per call.
  const s = stub({});
  const m = new ClaudeCliChatModel({
    readToken: async () => (answer ? TOKEN : null),
    bin: s.bin,
    workRoot: s.work,
  });
  const turn: ClaudeCliChatModel["turn"] = (r, onEvent) => {
    const config =
      answer === null
        ? {}
        : "status" in answer
          ? {
              lines: [
                {
                  type: "result",
                  subtype: "success",
                  is_error: true,
                  api_error_status: answer.status,
                  result: "secret echo",
                },
              ],
              exit: 1,
            }
          : { lines: linesFor(answer, r.outputTool !== undefined) };
    writeFileSync(join(s.dir, "config.json"), JSON.stringify(config));
    return m.turn(r, onEvent);
  };
  return {
    model: { available: () => m.available(), turn },
    delivered: () => s.calls().length,
  };
});

describe("ClaudeCliChatModel", () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => logs.push(line));
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenATurn_WhenTheCliRuns_ThenItGetsNoToolsAnAllowlistedEnvAndAnEmptyFolderRemovedAfter", async () => {
    const s = stub({ lines: linesFor({ chunks: ["Hi"], usage: null }, false) });
    process.env.SECRET_FOR_THE_TEST = "do-not-pass";
    try {
      expect(await model(s).turn(request, () => {})).toMatchObject({ outcome: "ok", text: "Hi" });
    } finally {
      delete process.env.SECRET_FOR_THE_TEST;
    }
    const [call] = s.calls();
    const { args, env, cwd } = call!;
    const valueOf = (flag: string) => args[args.indexOf(flag) + 1];
    expect(args[0]).toBe("-p");
    expect(valueOf("--tools")).toBe("");
    expect(valueOf("--setting-sources")).toBe("");
    expect(valueOf("--model")).toBe("claude-opus-5-5");
    expect(valueOf("--max-turns")).toBe("1");
    expect(args).not.toContain("--effort");
    expect(args).toEqual(
      expect.arrayContaining([
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
      ]),
    );
    expect(args).not.toContain("--json-schema");
    expect(call!.system).toBe("You help draft a brief.");
    expect(Object.keys(env).sort()).toEqual(
      expect.arrayContaining(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "HOME", "PATH"]),
    );
    expect(env.SECRET_FOR_THE_TEST).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("2000");
    expect(env.HOME).toBe(cwd);
    expect(cwd.startsWith(s.work)).toBe(true);
    // The turn's folder is gone, system prompt included.
    expect(readdirSync(s.work)).toEqual([]);
    expect(call!.stdin).toContain(
      "<user>\nFirst idea\n</user>\n<assistant>\nTell me more.\n</assistant>",
    );
    expect(call!.stdin.endsWith("It is a tea shop.")).toBe(true);
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain("tea shop");
  });

  it("GivenAnEffort_WhenTheCliRuns_ThenItIsPassedAsAFlag", async () => {
    const s = stub({ lines: linesFor({ chunks: ["Hi"], usage: null }, false) });
    await model(s).turn({ ...request, effort: "high" }, () => {});
    const { args } = s.calls()[0]!;
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
  });

  it("GivenAnOutputTool_WhenTheCliRuns_ThenTheSchemaAsksForTheReplyFirstAndTheReplyStreams", async () => {
    const answer = { chunks: ['A "tea" shop 🍵\nplan.'], usage: null, toolInput: { title: "Tea" } };
    const s = stub({ lines: linesFor(answer, true) });
    const events: ChatEvent[] = [];
    const result = await model(s).turn({ ...request, outputTool }, (e) => events.push(e));
    expect(result).toMatchObject({
      outcome: "ok",
      text: 'A "tea" shop 🍵\nplan.',
      toolInput: { title: "Tea" },
    });
    expect(events.length).toBeGreaterThan(1);
    expect(events.map((e) => (e.type === "text" ? e.text : "")).join("")).toBe(
      'A "tea" shop 🍵\nplan.',
    );
    const { args, system } = s.calls()[0]!;
    expect(args[args.indexOf("--max-turns") + 1]).toBe("3");
    expect(JSON.parse(args[args.indexOf("--json-schema") + 1]!)).toEqual(
      cliOutputSchema(outputTool),
    );
    expect(system).toContain("fill the `propose_draft` field instead");
  });

  it("GivenARetriedStructuredOutput_WhenItStreams_ThenOnlyTheFirstCallIsShown", async () => {
    const piece = (p: string) => delta({ type: "input_json_delta", partial_json: p });
    const s = stub({
      lines: [
        "not json",
        blockStart({ type: "tool_use", name: "StructuredOutput" }),
        piece('{"reply":"first"}'),
        blockStart({ type: "tool_use", name: "StructuredOutput" }),
        piece('{"reply":"second"}'),
        success({ structured_output: { reply: "second", propose_draft: null } }),
      ],
    });
    const events: ChatEvent[] = [];
    const result = await model(s).turn({ ...request, outputTool }, (e) => events.push(e));
    expect(events).toEqual([{ type: "text", text: "first" }]);
    expect(result).toMatchObject({ outcome: "ok", text: "second", toolInput: null });
  });

  it("GivenAReplyThatNeverStreamed_WhenTheTurnEnds_ThenItGoesOutWhole", async () => {
    const s = stub({
      lines: [
        { type: "assistant", message: { content: [{ type: "text", text: "Whole." }] } },
        success({ result: "" }),
      ],
    });
    const events: ChatEvent[] = [];
    expect(await model(s).turn(request, (e) => events.push(e))).toMatchObject({ text: "Whole." });
    expect(events).toEqual([{ type: "text", text: "Whole." }]);
  });

  it("GivenAStructuredTurnWithoutStructuredOutput_ThenAnError", async () => {
    const s = stub({ lines: [success({ result: "text only" })] });
    expect(await model(s).turn({ ...request, outputTool }, () => {})).toMatchObject({
      outcome: "error",
      reason: "the Claude CLI returned no structured output",
      billed: false,
    });
  });

  it.each([
    ["a refusal", "refusal", "refused"],
    ["a paused turn", "pause_turn", "paused"],
    ["a tool call", "tool_use", "end"],
  ])("GivenTheCliStopsOn%s_ThenTheStopIsMapped", async (_, stop_reason, stop) => {
    const s = stub({ lines: [success({ result: "x", stop_reason })] });
    expect(await model(s).turn(request, () => {})).toMatchObject({ outcome: "ok", stop });
  });

  it("GivenTheCliReportsAnErrorWithoutAStatus_ThenTheReasonNamesItsKindNotItsText", async () => {
    const s = stub({
      lines: [
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "echo of the tea shop",
          usage: cliUsage,
        },
      ],
      stderr: `bad token ${TOKEN}`,
      exit: 1,
    });
    const result = await model(s).turn(request, () => {});
    expect(result).toEqual({
      outcome: "error",
      status: null,
      reason: "the Claude CLI reported error_during_execution",
      usage: {
        inputTokens: 12,
        outputTokens: 3,
        cacheReadTokens: 4,
        cacheWriteTokens: 5,
        fetches: 0,
      },
      billed: false,
    });
    expect(logs.join("\n")).toContain("bad token [token]");
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain("tea shop");
  });

  it.each([0, 1, 10, TOKEN.length - 1, TOKEN.length, 150, 299, 300, 301])(
    "GivenALongStderrWithTheToken%iCharactersFromItsEnd_ThenNoPartOfTheTokenIsLogged",
    async (after) => {
      const s = stub({ stderr: `${"e".repeat(500)}${TOKEN}${"z".repeat(after)}`, exit: 1 });
      await model(s).turn(request, () => {});
      const logged = logs.join("\n");
      // No run of the token's characters survives: not the whole token, not a piece of it.
      for (let i = 0; i + 6 <= TOKEN.length; i++) {
        expect(logged).not.toContain(TOKEN.slice(i, i + 6));
      }
      expect(JSON.parse(logs.at(-1)!).stderr.length).toBeLessThanOrEqual(300);
    },
  );

  it.each([1, 2, 5, 6, 7, 8, 15, TOKEN.length - 1, TOKEN.length, 40])(
    "GivenTheTokenTwiceInALongStderrCut%iCharactersIntoTheFirst_ThenNoPartOfTheTokenIsLogged",
    async (cutAt) => {
      // The kept buffer is 300 + the token's length; pad so its start falls inside the first copy.
      const between = "m".repeat(20);
      const tail = "z".repeat(300 + cutAt - between.length - TOKEN.length);
      const s = stub({
        stderr: `${"e".repeat(500)}${TOKEN}${between}${TOKEN}${tail}`,
        exit: 1,
      });
      await model(s).turn(request, () => {});
      const stderr: string = JSON.parse(logs.at(-1)!).stderr;
      // Only the filler and the markers are left: not one character of either copy.
      expect(stderr.split("[token]").join("")).toMatch(/^[emz]*$/);
      expect(stderr).toContain("[token]");
      expect(stderr.length).toBeLessThanOrEqual(300);
    },
  );

  it("GivenATokenThatOverlapsItself_WhenACutPieceTouchesAWholeCopy_ThenBothAreCut", () => {
    const token = "abcab";
    expect(redactedTail(`ab${token} tail`, token, true)).toBe("[token] tail");
    expect(redactedTail(`cab mid ${token}${token} end`, token, true)).toBe(
      "[token] mid [token] end",
    );
    expect(redactedTail(`cab ${token}`, token, false)).toBe("cab [token]");
  });

  it("GivenTheCliExitsWithoutAResult_ThenAnError", async () => {
    const s = stub({ lines: [{ type: "system", subtype: "init" }], exit: 1 });
    expect(await model(s).turn(request, () => {})).toMatchObject({
      outcome: "error",
      reason: "the Claude CLI ended without a result",
    });
  });

  it("GivenTheCliHangs_WhenTheDeadlinePasses_ThenItIsKilledAndTheTurnTimesOut", async () => {
    const s = stub({ hangMs: 30_000 });
    const result = await model(s, { timeoutMs: 300 }).turn(request, () => {});
    expect(result).toMatchObject({ outcome: "error", reason: "the turn timed out", billed: false });
    expect(readdirSync(s.work)).toEqual([]);
  });

  it.each([
    ["a tool of its own", { tools: ["StructuredOutput", "Bash"], mcp_servers: [] }],
    ["an MCP server", { tools: [], mcp_servers: [{ name: "x", status: "connected" }] }],
  ])("GivenTheCliStartsWith%s_ThenTheTurnFailsAndNothingStreams", async (_, init) => {
    const [, ...rest] = linesFor({ chunks: ["Hi"], usage: null }, false);
    const s = stub({ lines: [{ type: "system", subtype: "init", ...init }, ...rest] });
    const events: ChatEvent[] = [];
    const result = await model(s).turn(request, (e) => events.push(e));
    expect(result).toMatchObject({
      outcome: "error",
      reason: "the Claude CLI started with tools",
      billed: false,
    });
    expect(events).toEqual([]);
  });

  it("GivenTheCliListsOnlyItsStructuredOutputTool_ThenTheTurnRuns", async () => {
    const [, ...rest] = linesFor({ chunks: ["Hi"], usage: null }, false);
    const init = { type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [] };
    const result = await model(stub({ lines: [init, ...rest] })).turn(request, () => {});
    expect(result).toMatchObject({ outcome: "ok", text: "Hi" });
  });

  it("GivenTheCliFloodsItsOutput_ThenTheTurnFails", async () => {
    const s = stub({ flood: 9 * 1024 * 1024 });
    expect(await model(s).turn(request, () => {})).toMatchObject({
      outcome: "error",
      reason: "the reply was too large",
    });
  });

  it("GivenNoBinaryOrAMissingOne_ThenOffOrAnErrorAndNeverAThrow", async () => {
    const off = new ClaudeCliChatModel({ readToken: async () => TOKEN, bin: null });
    expect(await off.available()).toBe(false);
    expect(await off.turn(request, () => {})).toEqual({ outcome: "off" });
    const s = stub({});
    const missing = model(s, { bin: join(s.dir, "nope") });
    expect(await missing.turn(request, () => {})).toMatchObject({
      outcome: "error",
      reason: "the Claude CLI could not start",
    });
    expect(
      await model(s, { workRoot: join(s.dir, "no", "such") }).turn(request, () => {}),
    ).toMatchObject({ outcome: "error", reason: "the Claude CLI could not start" });
  });

  it("GivenAnUnreadableToken_ThenUnavailableAndAnError", async () => {
    const s = stub({});
    const m = model(s, {
      readToken: async () => {
        throw new Error("denied");
      },
    });
    expect(await m.available()).toBe(false);
    expect(await m.turn(request, () => {})).toMatchObject({
      outcome: "error",
      reason: "the token can't be read",
    });
    expect(s.calls()).toEqual([]);
  });

  it("GivenATurnThatNamesHostsOrAToolNamedReply_ThenRefusedBeforeAnyCall", async () => {
    const s = stub({});
    const hosts = { ...request, fetchHosts: ["example.com"], maxFetches: 1 };
    expect(await model(s).turn(hosts, () => {})).toMatchObject({
      outcome: "error",
      reason: "the subscription route reads no web pages",
    });
    const reply = { ...request, outputTool: { ...outputTool, name: "reply" } };
    expect(await model(s).turn(reply, () => {})).toMatchObject({ outcome: "error" });
    expect(s.calls()).toEqual([]);
  });

  it("GivenTheProcessCapIsReached_WhenAnotherTurnStarts_ThenItIsRefusedNotQueued", async () => {
    const s = stub({ hangMs: 400, lines: linesFor({ chunks: ["ok"], usage: null }, false) });
    const m = model(s);
    const running = Array.from({ length: CHAT_CLI_PROCESSES }, () => m.turn(request, () => {}));
    await new Promise((r) => setTimeout(r, 50));
    expect(await m.turn(request, () => {})).toMatchObject({
      outcome: "error",
      reason: "too many chat turns at once",
    });
    expect((await Promise.all(running)).map((r) => r.outcome)).toEqual(["ok", "ok"]);
    expect(await m.turn(request, () => {})).toMatchObject({ outcome: "ok" });
  });
});

describe("the CLI's inputs", () => {
  it("GivenOneMessage_ThenThePromptIsThatMessage", () => {
    expect(cliPrompt([{ role: "user", content: "Hi" }])).toBe("Hi");
  });

  it("GivenNoOutputTool_ThenTheSystemPromptIsUnchanged", () => {
    expect(cliSystemPrompt("S", undefined)).toBe("S");
    expect(cliArgs(request, "/x/system.txt")).toContain("/x/system.txt");
  });

  it("GivenNoPath_ThenTheEnvStillHasOne", () => {
    const path = process.env.PATH;
    delete process.env.PATH;
    try {
      expect(cliEnv("t", "/h", 5).PATH).toBe("/usr/local/bin:/usr/bin:/bin");
    } finally {
      process.env.PATH = path;
    }
  });

  it("GivenOddUsage_ThenCountsAreNeverNegativeOrMissing", () => {
    expect(cliUsageOf(null)).toBeNull();
    expect(cliUsageOf({ input_tokens: -1, output_tokens: "x" })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      fetches: 0,
    });
  });
});
