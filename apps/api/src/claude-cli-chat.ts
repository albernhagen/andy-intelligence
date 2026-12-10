import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_LIMITS,
  chatRequestRefusal,
  type ChatEvent,
  type ChatMessage,
  type ChatModel,
  type ChatOutputTool,
  type ChatTurnRequest,
  type ChatTurnResult,
  type ChatUsage,
} from "@andy/contracts";
import { JsonStringField } from "./json-string-field";

/**
 * The `ChatModel` port's Claude subscription adapter (AI-461, ADR-0185). One turn is one run of
 * the real, unmodified Claude Code CLI (`claude -p`) on this machine, signed in with Andy's own
 * subscription token (`claude setup-token`). This file never calls the Messages API itself and
 * never sends the token anywhere but the CLI's environment.
 *
 * The CLI gets no tools at all (`--tools ""`), no MCP servers, no settings files, no session on
 * disk, and an empty working folder and home made for the turn and removed after it. So the
 * model can only write text: no shell, no files, no web pages (a turn that names hosts is
 * refused here; `ChatService` sends it to the Claude API). Its environment is an allowlist:
 * nothing of the control plane's own configuration is passed on.
 *
 * An output tool becomes the CLI's structured output: an object with the reply first and the
 * tool's input (or null) second, so the reply still streams while it is written.
 *
 * Nothing here is billed per call, so every failure is `billed: false`. Reply text is untrusted:
 * only text and usage leave this file; the CLI's stderr is logged cut short, with the token cut
 * out.
 */

/** Secret Manager secret ID for the token (Terraform `claude_subscription_token`). */
export const CLAUDE_SUBSCRIPTION_TOKEN_SECRET = "claude-subscription-token";

/** CLI processes at once on one instance (ADR-0028); a turn past it is refused, not queued. */
export const CHAT_CLI_PROCESSES = 2;

/** The CLI's output kept for one turn; past it the turn fails (a reply is far smaller). */
const STDOUT_MAX_BYTES = 8 * 1024 * 1024;
const STDERR_TAIL_CHARS = 300;
/** The one tool the CLI may list: its own, for `--json-schema` output. It runs nothing. */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
/** The field of the structured output that holds the reply text. */
const REPLY_FIELD = "reply";
/** The CLI's own turns: one answer, plus the structured-output call and one retry of it. */
const TURNS = { plain: 1, structured: 3 } as const;

export interface ClaudeCliChatConfig {
  /** The subscription token, read fresh on each turn; null or blank means none (`off`). */
  readToken: () => Promise<string | null>;
  /** Absolute path of the `claude` binary; null: not installed here (`off`). */
  bin: string | null;
  /** Where each turn's empty folder is made; the system temp folder by default. */
  workRoot?: string;
  /** Test seam: the turn's deadline. */
  timeoutMs?: number;
}

const log = (severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object) =>
  console.log(JSON.stringify({ severity, message, component: "claude-cli-chat", ...fields }));

/** The conversation as the CLI's one prompt: earlier messages tagged by role, then the newest. */
export function cliPrompt(messages: ChatMessage[]): string {
  const last = messages.at(-1)!;
  if (messages.length === 1) return last.content;
  const earlier = messages
    .slice(0, -1)
    .map((m) => `<${m.role}>\n${m.content}\n</${m.role}>`)
    .join("\n");
  return `The conversation so far, oldest first:\n\n${earlier}\n\nReply to the user's newest message:\n\n${last.content}`;
}

/** The structured output's schema for an output tool: the reply, then the tool's input or null. */
export function cliOutputSchema(tool: ChatOutputTool): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      [REPLY_FIELD]: {
        type: "string",
        description: "Your whole reply to the user. Write this field first.",
      },
      [tool.name]: { anyOf: [tool.inputSchema, { type: "null" }], description: tool.description },
    },
    required: [REPLY_FIELD, tool.name],
    additionalProperties: false,
  };
}

/** The system prompt with how to answer through structured output. */
export function cliSystemPrompt(system: string, tool: ChatOutputTool | undefined): string {
  if (!tool) return system;
  return `${system}

How to answer here: you have no tools except StructuredOutput. Always finish by calling StructuredOutput exactly once. Put your whole reply to the user in \`${REPLY_FIELD}\`, written first. Where the instructions above mention the \`${tool.name}\` tool, fill the \`${tool.name}\` field instead: ${tool.description} Set \`${tool.name}\` to null when you are not handing that back.`;
}

export function cliArgs(request: ChatTurnRequest, systemFile: string): string[] {
  const tool = request.outputTool;
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    request.model,
    "--max-turns",
    String(tool ? TURNS.structured : TURNS.plain),
    // AI-675: the route's effort level; unset keeps the model's default.
    ...(request.effort ? ["--effort", request.effort] : []),
    // No built-in tools, no MCP servers, no settings files, no skills, nothing kept on disk.
    "--tools",
    "",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt-file",
    systemFile,
    ...(tool ? ["--json-schema", JSON.stringify(cliOutputSchema(tool))] : []),
  ];
}

/** The CLI's environment: an allowlist, so no control-plane setting or credential is passed on. */
export function cliEnv(token: string, home: string, maxOutputTokens: number): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null;
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** The CLI's reported usage as ours; null when it reported none. */
export function cliUsageOf(usage: unknown): ChatUsage | null {
  if (!isObject(usage)) return null;
  return {
    inputTokens: count(usage.input_tokens),
    outputTokens: count(usage.output_tokens),
    cacheReadTokens: count(usage.cache_read_input_tokens),
    cacheWriteTokens: count(usage.cache_creation_input_tokens),
    fetches: 0,
  };
}

const STOP: Record<string, "end" | "max_tokens" | "paused" | "refused"> = {
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  pause_turn: "paused",
  refusal: "refused",
};

const failed = (reason: string, usage: ChatUsage | null = null, status: number | null = null) =>
  ({ outcome: "error", status, reason, usage, billed: false }) as const;

/**
 * The last `STDERR_TAIL_CHARS` of `raw` with the token cut out: every whole copy, and, when
 * `cut` (the start of `raw` was dropped), a leading piece that is the end of a copy. Copies are
 * found in `raw` itself, before anything is replaced, so no replacement can uncover a piece.
 */
export function redactedTail(raw: string, token: string, cut: boolean): string {
  if (token.length === 0) return raw.slice(-STDERR_TAIL_CHARS);
  const hide = new Array<boolean>(raw.length).fill(false);
  if (cut) {
    for (let k = Math.min(token.length - 1, raw.length); k >= 1; k--) {
      if (raw.startsWith(token.slice(token.length - k))) {
        hide.fill(true, 0, k);
        break;
      }
    }
  }
  for (let at = raw.indexOf(token); at !== -1; at = raw.indexOf(token, at + 1)) {
    hide.fill(true, at, at + token.length);
  }
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (!hide[i]) out += raw[i];
    else if (!hide[i - 1]) out += "[token]";
  }
  return out.slice(-STDERR_TAIL_CHARS);
}

export class ClaudeCliChatModel implements ChatModel {
  private running = 0;

  constructor(private readonly config: ClaudeCliChatConfig) {}

  async available(): Promise<boolean> {
    if (!this.config.bin) return false;
    try {
      return Boolean((await this.config.readToken())?.trim());
    } catch (err) {
      log("ERROR", "Claude subscription token unreadable", { error: String(err) });
      return false;
    }
  }

  async turn(
    request: ChatTurnRequest,
    onEvent: (event: ChatEvent) => void,
  ): Promise<ChatTurnResult> {
    const refused = chatRequestRefusal(request);
    if (refused) return failed(refused);
    if (request.fetchHosts.length > 0) return failed("the subscription route reads no web pages");
    if (request.outputTool?.name === REPLY_FIELD) return failed("a bad output tool");
    const bin = this.config.bin;
    if (!bin) return { outcome: "off" };

    let token: string | null;
    try {
      token = (await this.config.readToken())?.trim() || null;
    } catch (err) {
      log("ERROR", "Claude subscription token unreadable", { error: String(err) });
      return failed("the token can't be read");
    }
    if (!token) return { outcome: "off" };

    if (this.running >= CHAT_CLI_PROCESSES) return failed("too many chat turns at once");
    this.running += 1;
    let home: string | null = null;
    try {
      home = await mkdtemp(join(this.config.workRoot ?? tmpdir(), "chat-"));
      const systemFile = join(home, "system.txt");
      await writeFile(systemFile, cliSystemPrompt(request.system, request.outputTool), {
        mode: 0o600,
      });
      return await this.run(bin, token, home, systemFile, request, onEvent);
    } catch (err) {
      log("ERROR", "chat turn could not start", { error: String(err) });
      return failed("the Claude CLI could not start");
    } finally {
      this.running -= 1;
      if (home) await rm(home, { recursive: true, force: true }).catch(() => {});
    }
  }

  private run(
    bin: string,
    token: string,
    home: string,
    systemFile: string,
    request: ChatTurnRequest,
    onEvent: (event: ChatEvent) => void,
  ): Promise<ChatTurnResult> {
    const tool = request.outputTool;
    const timeoutMs = this.config.timeoutMs ?? CHAT_LIMITS.timeoutMs;
    return new Promise((resolve) => {
      const child = spawn(bin, cliArgs(request, systemFile), {
        cwd: home,
        env: cliEnv(token, home, request.maxOutputTokens),
        stdio: ["pipe", "pipe", "pipe"],
      });

      let timedOut = false;
      let tooLarge = false;
      let bytes = 0;
      let buffer = "";
      let stderrTail = "";
      let stderrCut = false;
      let hasTools = false;
      const seen: { result: Json | null } = { result: null };
      const texts: string[] = [];
      const streamed: string[] = [];
      /** The reply inside the first structured-output call, as it is written. */
      let reply: JsonStringField | null = null;
      let replyBlocks = 0;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);

      const emit = (text: string) => {
        if (!text) return;
        streamed.push(text);
        onEvent({ type: "text", text });
      };

      const onMessage = (message: Json) => {
        if (message.type === "system" && message.subtype === "init") {
          // Second check on `--tools ""`: stop a CLI that starts with any tool or MCP server.
          const tools = Array.isArray(message.tools) ? message.tools : [];
          const servers = Array.isArray(message.mcp_servers) ? message.mcp_servers : [];
          if (tools.some((t) => t !== STRUCTURED_OUTPUT_TOOL) || servers.length > 0) {
            hasTools = true;
            child.kill("SIGKILL");
          }
          return;
        }
        if (hasTools) return;
        if (message.type === "result") {
          seen.result = message;
          return;
        }
        if (message.type === "assistant" && isObject(message.message)) {
          const content = message.message.content;
          for (const block of Array.isArray(content) ? content : []) {
            if (isObject(block) && block.type === "text" && typeof block.text === "string") {
              texts.push(block.text);
            }
          }
          return;
        }
        if (message.type !== "stream_event" || !isObject(message.event)) return;
        const event = message.event;
        if (event.type === "content_block_start" && isObject(event.content_block)) {
          const block = event.content_block;
          const structured = block.type === "tool_use" && block.name === "StructuredOutput";
          // Only the first call streams: a retried one would show the reply twice.
          reply =
            tool && structured && replyBlocks++ === 0 ? new JsonStringField(REPLY_FIELD) : null;
          return;
        }
        if (event.type !== "content_block_delta" || !isObject(event.delta)) return;
        const delta = event.delta;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          // With an output tool the reply is the structured output's; other text isn't shown.
          if (!tool) emit(delta.text);
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          if (reply) emit(reply.feed(delta.partial_json));
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > STDOUT_MAX_BYTES) {
          tooLarge = true;
          child.kill("SIGKILL");
          return;
        }
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (!line) continue;
          try {
            const message: unknown = JSON.parse(line);
            if (isObject(message)) onMessage(message);
          } catch {
            // A stray log line: not ours to read.
          }
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        const all = `${stderrTail}${chunk}`;
        const keep = STDERR_TAIL_CHARS + token.length;
        if (all.length > keep) stderrCut = true;
        stderrTail = all.slice(-keep);
      });
      // A closed pipe (the CLI died early) must not throw: `close` reports the turn.
      child.stdin.on("error", () => {});
      child.stdin.end(cliPrompt(request.messages));

      let settled = false;
      const finish = (code: number | null, spawnError?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const warn = (reason: string, extra: object = {}) => {
          log("WARNING", "chat turn failed", {
            model: request.model,
            reason,
            exitCode: code,
            stderr: redactedTail(stderrTail, token, stderrCut),
            ...extra,
          });
        };
        if (spawnError) {
          warn("the Claude CLI could not start", { error: spawnError.message });
          return resolve(failed("the Claude CLI could not start"));
        }
        if (hasTools) {
          warn("the Claude CLI started with tools");
          return resolve(failed("the Claude CLI started with tools"));
        }
        if (timedOut) {
          warn("the turn timed out");
          return resolve(failed("the turn timed out"));
        }
        if (tooLarge) {
          warn("the reply was too large");
          return resolve(failed("the reply was too large"));
        }
        const final = seen.result;
        if (!final) {
          warn("the Claude CLI ended without a result");
          return resolve(failed("the Claude CLI ended without a result"));
        }
        const usage = cliUsageOf(final.usage);
        if (final.is_error === true || final.subtype !== "success") {
          const status = typeof final.api_error_status === "number" ? final.api_error_status : null;
          // Never the CLI's own error text: it may echo the conversation.
          const kind = typeof final.subtype === "string" ? final.subtype : "an error";
          const reason =
            status === null
              ? `the Claude CLI reported ${kind === "success" ? "an error" : kind}`
              : `the Claude subscription answered ${status}`;
          warn(reason);
          return resolve(failed(reason, usage, status));
        }
        const output = isObject(final.structured_output) ? final.structured_output : null;
        if (tool && !output) {
          warn("the Claude CLI returned no structured output");
          return resolve(failed("the Claude CLI returned no structured output", usage));
        }
        const text =
          tool && output
            ? typeof output[REPLY_FIELD] === "string"
              ? output[REPLY_FIELD]
              : streamed.join("")
            : typeof final.result === "string" && final.result
              ? final.result
              : texts.join("");
        // A reply that never streamed (not the first field, or no partial messages) goes out whole.
        if (streamed.length === 0 && text) onEvent({ type: "text", text });
        const stop = (typeof final.stop_reason === "string" && STOP[final.stop_reason]) || "end";
        const toolInput = tool && output ? (output[tool.name] ?? null) : null;
        log("INFO", "chat turn done", {
          model: request.model,
          stop,
          usage,
          tool: toolInput !== null,
        });
        resolve({ outcome: "ok", text, stop, usage, toolInput });
      };
      child.on("error", (err) => finish(null, err));
      child.on("close", (code) => finish(code));
    });
  }
}
