import type { ParityEntry } from "./parity/types";

/**
 * Project settings the web's PATCH writes that MCP may not set (AI-780), each with why. Every
 * other `ProjectSettings` field needs a `set_setting` entry named in the PATCH action.
 */
export const WEB_ONLY_SETTINGS: Readonly<Record<string, string>> = {
  buildEnabled: "Builds is set only in the app (ADR-0063).",
  autoMerge: "Retired for merge mode (ADR-0134); kept in storage for the suggestion.",
};

/**
 * What breaks settings parity (AI-780): a web setting with no MCP way to set it, an entry naming a
 * setting `set_setting` doesn't have, a catalog setting no action claims, or an entry with
 * settings but not `set_setting` (or the reverse). `fields`: the keys the web's PATCH accepts.
 */
export function settingsGaps(
  fields: readonly string[],
  catalog: readonly string[],
  entries: readonly ParityEntry[],
  webOnly: Readonly<Record<string, string>> = WEB_ONLY_SETTINGS,
): string[] {
  const gaps: string[] = [];
  const patch = entries.find((e) => e.routes.includes("PATCH /api/projects/:projectId"));
  const patchSettings = new Set<string>(patch?.settings ?? []);
  for (const f of fields) {
    if (!(f in webOnly) && !patchSettings.has(f)) gaps.push(`${f}: web setting with no MCP way`);
  }
  const claimed = new Set<string>();
  for (const e of entries) {
    for (const s of e.settings ?? []) {
      claimed.add(s);
      if (!catalog.includes(s)) gaps.push(`${e.action}: ${s} is not a set_setting setting`);
    }
    const named = (e.settings?.length ?? 0) > 0;
    if (named && !e.tools.includes("set_setting")) {
      gaps.push(`${e.action}: names settings but not set_setting`);
    }
    if (!named && e.tools.includes("set_setting")) {
      gaps.push(`${e.action}: uses set_setting but names no setting`);
    }
  }
  for (const s of catalog) {
    if (!claimed.has(s)) gaps.push(`${s}: in set_setting but in no action`);
  }
  return gaps;
}
