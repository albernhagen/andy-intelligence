import { z } from "zod";

/**
 * Blockers an agent task reports in its result (AI-669, ADR-0241): what in its environment
 * stopped it, as data instead of prose. Every step's result schema (build, fix, sync, verify,
 * refine) has an optional `blockers` list. Untrusted agent text: a blocker is a hint the failure
 * classifier reads before any text pattern, never proof that the platform is at fault on its own.
 *
 * Kinds: `sandbox_network` a host or proxy the sandbox refused; `sandbox_path` a path it kept
 * read-only or denied; `missing_tool` a command or runtime the environment lacks;
 * `missing_credential` a token, key or sign-in it needed and didn't have; `other` anything else.
 */
export const BlockerKind = z.enum([
  "sandbox_network",
  "sandbox_path",
  "missing_tool",
  "missing_credential",
  "other",
]);
export type BlockerKind = z.infer<typeof BlockerKind>;

/** Caps (ADR-0028): the detail is one line; a result keeps at most `max` blockers. */
export const BLOCKER_LIMITS = { detail: 300, max: 5 } as const;

export const RunBlocker = z.object({
  kind: BlockerKind,
  /** One line: the host, path, tool or credential's name and what failed. Never a secret value. */
  detail: z.string().min(1).max(BLOCKER_LIMITS.detail),
});
export type RunBlocker = z.infer<typeof RunBlocker>;

/** One line, whitespace collapsed, cut to the cap with a marked end. */
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > BLOCKER_LIMITS.detail
    ? `${line.slice(0, BLOCKER_LIMITS.detail - 1)}…`
    : line;
}

/**
 * The blockers in a result's `blockers` value, read leniently so they never reject a result: a
 * detail over its cap is cut, an unknown kind is `other`, entries that aren't a kind and a
 * detail are dropped, repeats (same kind and detail) kept once, at most `BLOCKER_LIMITS.max`.
 */
export function blockersOf(value: unknown): RunBlocker[] {
  if (!Array.isArray(value)) return [];
  const out: RunBlocker[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 50)) {
    if (out.length >= BLOCKER_LIMITS.max) break;
    if (typeof item !== "object" || item === null) continue;
    const { kind, detail } = item as { kind?: unknown; detail?: unknown };
    if (typeof detail !== "string") continue;
    const line = oneLine(detail.slice(0, 4 * BLOCKER_LIMITS.detail));
    if (line === "") continue;
    const parsed = BlockerKind.safeParse(kind);
    const blocker = { kind: parsed.success ? parsed.data : ("other" as const), detail: line };
    const key = `${blocker.kind}\n${blocker.detail.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(blocker);
  }
  return out;
}

/**
 * The `blockers` field of a step's result schema: optional (absent stays absent), read with
 * `blockersOf` (a long detail is cut, never a rejected result).
 */
export const ResultBlockers = z.unknown().transform(blockersOf).optional();

/** The `blockers` value of a raw result, whatever else it holds or whether it is valid. */
export function resultBlockers(output: unknown): RunBlocker[] {
  if (typeof output !== "object" || output === null) return [];
  return blockersOf((output as { blockers?: unknown }).blockers);
}

/** Caps (ADR-0028) on the refused edit paths a report carries (AI-965). */
export const DENIED_EDIT_LIMITS = { path: 300, max: 10 } as const;

/**
 * AI-965: the refused edit paths of a report's `deniedEdits` value, read leniently: non-strings,
 * empty, over-long, absolute or `..` paths are dropped, repeats kept once, at most
 * `DENIED_EDIT_LIMITS.max`. Unlike a blocker, these come from the task runner's own record.
 */
export function deniedEditsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value.slice(0, 50)) {
    if (out.length >= DENIED_EDIT_LIMITS.max) break;
    if (typeof item !== "string") continue;
    const path = item.trim();
    if (path === "" || path.length > DENIED_EDIT_LIMITS.path || /[\n\r]/.test(path)) continue;
    if (path.startsWith("/") || path.split("/").includes("..")) continue;
    if (!out.includes(path)) out.push(path);
  }
  return out;
}
