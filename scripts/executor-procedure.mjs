#!/usr/bin/env node
// Executor step procedure (ADR-0032, ADR-0054): builds the agent's prompt from the step's
// procedure (platform/procedures/<step>.md, from the platform's commit) followed by the run's
// prompt, and the `--json-schema` argument from <step>.schema.json when there is one.
//
// Env: STEP (validated by the context job), RUN_PROMPT_GZ (the run's prompt, gzip then base64;
// untrusted ticket text), PROCEDURES_DIR, GITHUB_OUTPUT, and for sync runs SYNC_CONFLICTS_FILE (a
// file of NUL-separated paths the executor's merge left conflicted; AI-72). Appends `prompt` and,
// with a schema, `schema_args` outputs. Without a prompt it appends `error` and exits 1 (AI-1528).
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const STEP = /^[a-z][a-z-]{0,31}$/;

/**
 * Why the task stopped, for the run report. The control plane files a failure as the platform's
 * setup by the words "agent did not run" (`failure-cause.ts`).
 */
export const NO_PROMPT =
  "The prompt was empty or unreadable in the agent job, so the agent did not run (GitHub drops a job output that looks like a secret)";

/** The context job accepts 200,000 characters, at most 4 bytes each. */
const MAX_PROMPT_BYTES = 800_000;

/** The run's prompt from the context job's encoded output; null when none of it, or not all, came. */
export function decodeRunPrompt(encoded) {
  try {
    const text = gunzipSync(Buffer.from(encoded ?? "", "base64"), {
      maxOutputLength: MAX_PROMPT_BYTES,
    }).toString("utf8");
    return text.trim() === "" ? null : text;
  } catch {
    return null;
  }
}

/** The procedure first (stable prefix for caching, ADR-0046), then the run's prompt. */
export function buildPrompt(procedure, runPrompt) {
  return procedure === null ? runPrompt : `${procedure.trimEnd()}\n\n---\n\n${runPrompt}`;
}

/**
 * `--json-schema '<compact JSON>'` for claude_args, which the action splits like a shell line:
 * the schema must be a JSON object and contain no single quote.
 */
export function schemaArgs(schemaText) {
  let schema;
  try {
    schema = JSON.parse(schemaText);
  } catch {
    throw new Error("schema is not valid JSON");
  }
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error("schema is not a JSON object");
  }
  const compact = JSON.stringify(schema);
  if (compact.includes("'")) throw new Error("schema must not contain a single quote");
  return `--json-schema '${compact}'`;
}

/** Most conflicted paths named in a sync prompt; the agent finds the rest with git grep. */
export const MAX_LISTED_CONFLICTS = 50;

/**
 * A sync run's prompt with the files the executor's merge left conflicted (AI-72). Paths are repo
 * data: one per line, control characters dropped, capped in count and length.
 */
export function withConflicts(runPrompt, conflicts) {
  const paths = (conflicts ?? "")
    .split("\0")
    .map((p) => [...p].filter((c) => c.charCodeAt(0) > 0x1f && c !== "\u007f").join(""))
    .map((p) => p.slice(0, 300))
    .filter((p) => p !== "");
  if (paths.length === 0) return `${runPrompt}\n\nThe merge left no conflicts.`;
  const listed = paths.slice(0, MAX_LISTED_CONFLICTS).map((p) => `- ${p}`);
  if (paths.length > MAX_LISTED_CONFLICTS)
    listed.push(`- … and ${paths.length - MAX_LISTED_CONFLICTS} more`);
  return `${runPrompt}\n\nFiles with conflict markers after the merge:\n${listed.join("\n")}`;
}

/** Reads the step's files; null where a file doesn't exist. */
export function loadStep(dir, step) {
  if (!STEP.test(step)) throw new Error(`invalid step "${step}"`);
  const read = (name) => {
    const path = join(dir, name);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  return { procedure: read(`${step}.md`), schema: read(`${step}.schema.json`) };
}

/** GitHub output lines; the multi-line prompt uses a random delimiter it can't contain. */
export function outputs({ procedure, schema }, runPrompt) {
  const prompt = buildPrompt(procedure, runPrompt);
  let delimiter;
  do delimiter = `PROMPT_${randomBytes(16).toString("hex")}`;
  while (prompt.includes(delimiter));
  const lines = [`prompt<<${delimiter}`, prompt, delimiter];
  if (schema !== null) lines.push(`schema_args=${schemaArgs(schema)}`);
  return `${lines.join("\n")}\n`;
}

/** The step, run from its environment; returns the exit code. */
export function main(env, log = (text) => process.stdout.write(text)) {
  const step = env.STEP ?? "";
  const outputFile = env.GITHUB_OUTPUT ?? "/dev/stdout";
  const runPrompt = decodeRunPrompt(env.RUN_PROMPT_GZ);
  if (runPrompt === null) {
    appendFileSync(outputFile, `error=${NO_PROMPT}\n`);
    log(`::error title=claude-executor::${NO_PROMPT}\n`);
    return 1;
  }
  try {
    const files = loadStep(env.PROCEDURES_DIR ?? "", step);
    const conflictsFile = env.SYNC_CONFLICTS_FILE ?? "";
    appendFileSync(
      outputFile,
      outputs(
        files,
        step === "sync"
          ? withConflicts(
              runPrompt,
              conflictsFile && existsSync(conflictsFile) ? readFileSync(conflictsFile, "utf8") : "",
            )
          : runPrompt,
      ),
    );
    log(
      `Step ${step}: procedure ${files.procedure === null ? "no" : "yes"}, schema ${files.schema === null ? "no" : "yes"}.\n`,
    );
    return 0;
  } catch (err) {
    log(`::error title=claude-executor::${step}: ${err instanceof Error ? err.message : err}\n`);
    return 1;
  }
}

// realpath: under a symlinked folder this must still run, never exit 0 with no prompt.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.env);
}
