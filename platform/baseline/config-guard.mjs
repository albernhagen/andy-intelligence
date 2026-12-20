// The CLI's guard for a project with a baseline config (AI-603, ADR-0217). The CLI runs on Andy's
// `gh` login and can't read the control plane, so it can't know which paths, rules or checks the
// project turned off or keeps local. ADR-0217 forbids taking a deviation from the repo, so the
// repo's `.andy/baseline.json` `overrides` (the update PR's mirror) is used only as a signal that a
// config exists: its ids and states are never read. The signal can only make the CLI do less:
// `apply` leaves the sections a config can change alone, and `check` shows their differences as
// `differs`, not drift. A repo without the mirror gets the full baseline, the strict default.

/** Sections a baseline config can change: rules off or kept local, off workflows' required checks, paths. */
export const CONFIG_SECTIONS = new Set(["ruleset", "tags", "tag-create", "files"]);

const isState = (s) => s?.state === "off" || s?.state === "keep-local";

/**
 * How many deviations the record mirrors (off or keep-local, paths and rules), or null when the
 * record can't be read as JSON. A count, never which ones: nothing here takes a deviation.
 */
export function mirroredDeviations(recordText) {
  if (recordText === null || recordText === undefined) return 0;
  let record;
  try {
    record = JSON.parse(recordText);
  } catch {
    return null;
  }
  const o = record && typeof record === "object" ? record.overrides : null;
  if (!o || typeof o !== "object") return 0;
  let n = 0;
  for (const map of [o.paths, o.rules])
    if (map && typeof map === "object") n += Object.values(map).filter(isState).length;
  return n;
}

const PAGE = "project settings → Platform files";

/**
 * The sections `apply` may write and why it leaves the others alone. A record that isn't JSON
 * can't rule a config out, so it holds the config's sections too (fail closed).
 */
export function applyPlan(names, recordText) {
  const n = mirroredDeviations(recordText);
  if (n === 0) return { names, held: [], reason: null };
  const held = names.filter((s) => CONFIG_SECTIONS.has(s));
  const why =
    n === null
      ? ".andy/baseline.json isn't JSON, so the CLI can't tell whether the project has a baseline config"
      : `.andy/baseline.json records ${n} baseline config deviation${n === 1 ? "" : "s"}`;
  return {
    names: names.filter((s) => !CONFIG_SECTIONS.has(s)),
    held,
    reason: `not applied: ${held.join(", ")}. ${why}, and the CLI can't read the config from the control plane (ADR-0217), so it would re-add off rules and dropped checks. Use Apply settings in ${PAGE}: the App applies them with the config.`,
  };
}

/**
 * `check`'s results with a config's sections downgraded from `drift` to `differs`: the
 * differences are still printed, but the CLI can't tell a configured deviation from drift, so
 * they don't fail the check. Only a JSON record with deviations does this; no record or a broken
 * one keeps every difference as drift. Returns { results, note } (note null when nothing changed).
 */
export function checkResults(results, recordText) {
  const n = mirroredDeviations(recordText);
  if (!n) return { results, note: null };
  let changed = false;
  const out = results.map((r) => {
    if (r.status !== "drift" || !CONFIG_SECTIONS.has(r.section)) return r;
    changed = true;
    return { ...r, status: "differs" };
  });
  return {
    results: out,
    note: changed
      ? `differs: the project has a baseline config (.andy/baseline.json records ${n} deviation${n === 1 ? "" : "s"}) the CLI can't read (ADR-0217), so these may be configured off or kept local. Not counted as drift: ${PAGE} shows drift with the config.`
      : null,
  };
}
