// Web search for refine and spike tasks (AI-1472, ADR-0743): the rules their permission profile
// must hold (executor-profile.mjs) and what their log says they searched for (executor-report.mjs).
import { sandboxProblems } from "./executor-sandbox-rules.mjs";

/**
 * The profile entries that may search the web, and the only ones: refine, and the build of a spike
 * ticket. The workflow picks them when the run context has a `webSearchCap`.
 */
export const WEB_SEARCH_STEPS = new Set(["refine-search", "spike"]);

/**
 * What a searching task never gets: an address of its own choosing, a subagent of its own (its
 * searches would miss the log), or a tool that starts a later turn. Claude Code counts the cap per
 * turn, so a wake-up, a monitor or a scheduled prompt would refill it.
 */
export const WEB_SEARCH_DENIED = [
  "WebFetch",
  "Task",
  "Agent",
  "Workflow",
  "Skill",
  "ScheduleWakeup",
  "CronCreate",
  "Monitor",
  "SendMessage",
];

/** The most searches a cap may allow, whatever the control plane asks (it asks for 5). */
export const MAX_WEB_SEARCH_CAP = 10;

/** Claude Code (2.1.212 on) refuses WebSearch calls past this number in one turn. */
export const WEB_SEARCH_CAP_ENV = "CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION";

/**
 * A searching task's environment: the cap, and nothing that could end in a second turn (a finished
 * background command starts one).
 */
const searchEnv = (cap) => ({
  [WEB_SEARCH_CAP_ENV]: String(cap),
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
});

/** Why the built settings are unsafe for their step's web access, or [] when they hold. */
function webSearchProblems(step, settings) {
  const { allow = [], deny = [] } = settings.permissions ?? {};
  if (!WEB_SEARCH_STEPS.has(step)) {
    return allow.some((rule) => /^WebSearch\b/.test(rule)) ? ["this step may not search"] : [];
  }
  const denied =
    step === "spike" ? WEB_SEARCH_DENIED : ["Bash", "Edit", "Write", ...WEB_SEARCH_DENIED];
  const problems = denied.filter((tool) => !deny.includes(tool)).map((t) => `${t} is not denied`);
  if (allow.some((rule) => /^WebFetch\b/.test(rule))) problems.push("WebFetch is allowed");
  for (const name of Object.keys(searchEnv(1))) {
    if (!settings.env?.[name]) problems.push(`${name} is not set`);
  }
  return problems;
}

/** Throws unless the web search rules hold, and a spike's Bash is held in the build sandbox. */
export function requireSafeWebSearch(step, settings) {
  const problems = webSearchProblems(step, settings);
  if (step === "spike") problems.push(...sandboxProblems(settings.sandbox ?? {}));
  if (problems.length > 0) throw new Error(`unsafe ${step} profile: ${problems.join("; ")}`);
}

/** Sets the cap for a searching step; refuses one without a cap, and a cap on any other step. */
export function withWebSearchCap(settings, step, cap) {
  if (!WEB_SEARCH_STEPS.has(step)) {
    if (cap) throw new Error(`the ${step} step may not search the web`);
    return settings;
  }
  if (!Number.isInteger(cap) || cap < 1 || cap > MAX_WEB_SEARCH_CAP) {
    throw new Error(`the ${step} step needs --web-search-cap, 1 to ${MAX_WEB_SEARCH_CAP}`);
  }
  settings.env = { ...settings.env, ...searchEnv(cap) };
  return settings;
}

/** Calls sent, and one query's length (the control plane's WEB_SEARCH_LIMITS). The report has a size cap. */
export const MAX_WEB_SEARCHES = 20;
export const MAX_WEB_QUERY = 500;

/** How Claude Code answers a call past the cap. */
const REFUSED = "Web search was not performed";

const blocksOf = (messages, type) =>
  messages.flatMap((m) =>
    m?.type === type && Array.isArray(m.message?.content)
      ? m.message.content.filter(Boolean).map((block) => ({ block, message: m }))
      : [],
  );

const textOf = (content) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));

/** Each WebSearch call's answer by its id: its text, and how many searches the provider ran. */
function answers(messages) {
  const found = new Map();
  for (const { block, message } of blocksOf(messages, "user")) {
    if (block.type !== "tool_result") continue;
    const count = message.tool_use_result?.searchCount;
    found.set(block.tool_use_id, {
      text: textOf(block.content),
      searches: Number.isInteger(count) && count >= 0 ? count : null,
    });
  }
  return found;
}

/** Every WebSearch call in the log, in order: its query, and its answer when the log has one. */
function searchCalls(messages) {
  const answered = answers(messages);
  const calls = new Map();
  for (const { block } of blocksOf(messages, "assistant")) {
    if (block.type !== "tool_use" || block.name !== "WebSearch") continue;
    const query = String(block.input?.query ?? "").trim() || "(no query)";
    calls.set(block.id ?? `#${calls.size}`, { query, answer: answered.get(block.id) });
  }
  return [...calls.values()];
}

/** A longer query is cut, and says how long it was. */
const cut = (text) =>
  text.length > MAX_WEB_QUERY
    ? `${text.slice(0, MAX_WEB_QUERY)}… (${text.length} characters in all)`
    : text;

/**
 * `{ calls: [{ query, refused, searches }], omitted }`: every WebSearch call in the task's log.
 * Claude Code writes the log, so this doesn't rest on what the agent says it searched for.
 * `searches` is how many searches the provider ran for the call (it may reword and repeat one;
 * null: unknown). Past the limit, refused calls are left out first, and `omitted` counts what is.
 * Null without a cap (the task has no web search) or a log.
 */
export function webSearches(messages, cap) {
  if (!(cap > 0) || !Array.isArray(messages)) return null;
  const all = searchCalls(messages).map(({ query, answer }) => ({
    query: cut(query),
    refused: answer?.text.includes(REFUSED) ?? false,
    searches: answer?.searches ?? null,
  }));
  const some = all.length > MAX_WEB_SEARCHES ? all.filter((c) => !c.refused) : all;
  const calls = some.slice(0, MAX_WEB_SEARCHES);
  return { calls, omitted: all.length - calls.length };
}

const page = (url) => String(url).replace(/#.*$/, "").replace(/\/$/, "");

/**
 * The result with only the web findings whose page a search returned: an address the agent made up,
 * or took from elsewhere, is no source. Any other result comes back as it is.
 */
export function withFoundPages(output, messages) {
  if (!Array.isArray(output?.webFindings)) return output;
  const returned = new Set(
    searchCalls(Array.isArray(messages) ? messages : []).flatMap(({ answer }) =>
      [...(answer?.text ?? "").matchAll(/https:\/\/[^\s"'<>\\]+/g)].map(([url]) => page(url)),
    ),
  );
  return { ...output, webFindings: output.webFindings.filter((f) => returned.has(page(f?.url))) };
}
