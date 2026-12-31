/* global AbortSignal, Buffer */
// What the review's package lookups share (AI-1440: npm, AI-1475: Go): capped requests to fixed
// public hosts with no credential, and untrusted text printed so it stays data.

/** Caps (ADR-0028): packages looked up, at once, per request and in all. */
export const MAX_LOOKUPS = 60;
const CONCURRENCY = 8;
const TIMEOUT_MS = 15_000;
const DEADLINE_MS = 120_000;
const MAX_BYTES = 50 * 1024 * 1024;
export const DAY_MS = 86_400_000;

/** Untrusted text as one short code span: printable ASCII, no backticks. */
export function code(value, max = 200) {
  const text = String(value ?? "")
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/`/g, "'")
    .trim();
  return `\`${text.length > max ? `${text.slice(0, max)}...` : text || " "}\``;
}

export const day = (iso, now) => {
  const at = Date.parse(iso ?? "");
  if (Number.isNaN(at)) return "unknown";
  return `${new Date(at).toISOString().slice(0, 10)} (${Math.floor((now - at) / DAY_MS)} days ago)`;
};

export const list = (names, max) =>
  names.length === 0
    ? "none"
    : `${names
        .slice(0, max)
        .map((n) => code(n, 80))
        .join(", ")}${names.length > max ? ` and ${names.length - max} more` : ""}`;

/** What wasn't checked, one line per reason. */
export function missedLines(notChecked) {
  const reasons = new Map();
  for (const { name, why } of notChecked) reasons.set(why, [...(reasons.get(why) ?? []), name]);
  return [...reasons].map(([why, names]) => `- ${list(names, 2000)}: ${why}`).join("\n") || "None.";
}

/** GETs text; null when the host doesn't have it. Throws a short reason on any failure. */
async function getOnce(url, fetcher) {
  const res = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`it answered ${res.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error("its answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function getText(url, fetcher) {
  try {
    return await getOnce(url, fetcher);
  } catch {
    return getOnce(url, fetcher);
  }
}

/** Runs `look` on each name, a few at once, until the time is up. Never throws. */
export async function lookUpAll(names, look, clock) {
  const queue = [...names];
  const results = new Map();
  const stopAt = clock() + DEADLINE_MS;
  const worker = async () => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const result =
        clock() > stopAt
          ? { lines: [], problem: "out of time" }
          : await look(name).catch(() => ({
              lines: [],
              problem: "the registry's answer couldn't be read",
            }));
      results.set(name, result);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}
