// Whether a managed repo's `.andy/baseline.json` says its project has a baseline config the CLI
// can't read (AI-603, AI-795). Split from baseline.mjs; pure.

/**
 * AI-603: whether the repo's `.andy/baseline.json` says its project has a baseline config with
 * deviations: `{ configured, why }`. This CLI's `gh` login can't read the control plane's config,
 * so on such a repo `apply` would undo the deviations and `check` would report them as drift. The
 * record is only a reason to stop: no deviation is ever taken from it (ADR-0217). A record that
 * can't be read can't rule a config out, so it stops too.
 */
export function configGuard(recordText) {
  if (recordText === null || recordText === undefined) return { configured: false, why: null };
  let record;
  try {
    record = JSON.parse(recordText);
  } catch {
    return {
      configured: true,
      why: ".andy/baseline.json isn't JSON, so a baseline config can't be ruled out",
    };
  }
  const o = record && typeof record === "object" ? record.overrides : undefined;
  if (o === undefined || o === null) return { configured: false, why: null };
  if (!readableOverrides(o))
    return { configured: true, why: ".andy/baseline.json has unreadable overrides" };
  const parts = overrideParts(o);
  if (parts.length === 0) return { configured: false, why: null };
  const why = `.andy/baseline.json records ${parts.join(" and ")}`;
  // AI-795: only the project's own checks: `check` can still compare the rulesets with them
  // added (they only add gates, and `check` writes nothing); `apply` still skips.
  const deviations = Object.keys(o.paths ?? {}).length + Object.keys(o.rules ?? {}).length;
  if (deviations === 0) return { configured: true, why, checksOnly: [...o.requiredChecks] };
  return { configured: true, why };
}

const isMap = (m) => m !== null && typeof m === "object" && !Array.isArray(m);

/** Overrides the guard can count: maps of paths and rules, a list of required checks (AI-795). */
function readableOverrides(o) {
  return (
    isMap(o) &&
    [o.paths, o.rules].every((m) => m === undefined || isMap(m)) &&
    (o.requiredChecks === undefined ||
      (Array.isArray(o.requiredChecks) &&
        o.requiredChecks.every((c) => typeof c === "string" && c.length > 0 && c.length <= 100)))
  );
}

/**
 * What the record lists, in words: deviations, and (AI-795) the project's own required checks,
 * which sit in a ruleset this login can't build, so `apply` would drop them and `check` would call
 * them drift.
 */
function overrideParts(o) {
  const count = Object.keys(o.paths ?? {}).length + Object.keys(o.rules ?? {}).length;
  const checks = (o.requiredChecks ?? []).length;
  const parts = [];
  if (count > 0)
    parts.push(`${count} ${count === 1 ? "item" : "items"} this project turned off or keeps local`);
  if (checks > 0)
    parts.push(`${checks} required ${checks === 1 ? "check" : "checks"} of the project's own`);
  return parts;
}
