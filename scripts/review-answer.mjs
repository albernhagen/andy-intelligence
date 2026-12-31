#!/usr/bin/env node
/* global URL */
// The answer of a review agent whose step failed only because it went past its turn limit
// (AI-1447). claude-code-action drops a finished result that took more turns than --max-turns, but
// keeps it in its execution file, which the action writes and the agent (Read, Glob, Grep) can't.
//
// Usage: node scripts/review-answer.mjs
// Env: ROLE (security | adversarial), OUTCOME (the agent step's), EXECUTION_FILE, MAX_TURNS.
// Prints the findings on one line, or nothing when there is no such answer.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ROLES } from "./review-gate.mjs";
import { readResult } from "./review-packages.mjs";

/**
 * claude-code-action's own over-limit rule: a finished, non-error result with an answer whose turns
 * are over `maxTurns`, in a failed (never cancelled) step. The same rule as the executor's
 * `finishedOverTurnCap` (executor-report.mjs, AI-1197; a test keeps them alike), copied because the
 * secrets check guards `scripts/review-*` and not that file.
 */
export function finishedOverTurnCap({ outcome, result, maxTurns }) {
  if (outcome !== "failure" || !Number.isFinite(maxTurns) || maxTurns <= 0) return false;
  if (result?.subtype !== "success" || result.is_error !== false) return false;
  if (result.structured_output === undefined || result.structured_output === null) return false;
  return Number.isFinite(result.num_turns) && result.num_turns > maxTurns;
}

const TYPES = {
  object: (v) => typeof v === "object" && v !== null && !Array.isArray(v),
  array: Array.isArray,
  string: (v) => typeof v === "string",
  integer: Number.isInteger,
  boolean: (v) => typeof v === "boolean",
};

/** Whether `value` fits a review schema: the types, `enum`s and `required` names those two use. */
export function matches(schema, value) {
  if (!TYPES[schema.type]?.(value)) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === "array") return value.every((item) => matches(schema.items, item));
  if (schema.type !== "object") return true;
  if (!(schema.required ?? []).every((name) => Object.hasOwn(value, name))) return false;
  return Object.entries(schema.properties ?? {}).every(
    ([name, child]) => !Object.hasOwn(value, name) || matches(child, value[name]),
  );
}

const schemaOf = (role) =>
  JSON.parse(
    readFileSync(
      new URL(`../${ROLES[role].procedure.replace(/\.md$/, ".schema.json")}`, import.meta.url),
      "utf8",
    ),
  );

/** The findings JSON of a review that finished past its turn limit; "" for any other failed run. */
export function overLimitFindings({ role, outcome, messages, maxTurns }) {
  const result = Array.isArray(messages) ? messages.findLast((m) => m?.type === "result") : null;
  if (!finishedOverTurnCap({ outcome, result, maxTurns })) return "";
  const answer = result.structured_output;
  return matches(schemaOf(role), answer) ? JSON.stringify(answer) : "";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const findings = overLimitFindings({
    role: env.ROLE,
    outcome: env.OUTCOME,
    messages: readResult(env.EXECUTION_FILE ?? ""),
    maxTurns: Number.parseInt(env.MAX_TURNS ?? "", 10),
  });
  process.stdout.write(findings);
}
