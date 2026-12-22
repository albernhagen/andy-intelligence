import {
  BASELINE_CONFIG_LIMITS,
  BaselineCheckName,
  BaselineConfig,
  BaselineReason,
  type BaselineItemSetting,
  type BaselineItemState,
  type EventActor,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";

/**
 * Per-project platform files configuration (AI-582, ADR-0217, epic AI-581): what a managed project
 * turns off or keeps its own version of, and what that resolves to. Drift, update PRs, ruleset
 * rollout, catch-ups and the system review all read `resolveBaseline` (AI-585, AI-587), so they
 * agree. Absent = follow: a new baseline item is on everywhere by default.
 */

/**
 * The security floor: the one place it is kept (ADR-0217). These stay `follow` in every managed
 * project: the setters refuse them, and the resolver ignores a stored deviation (one set before a
 * path joined the floor) and reports it. Rule keys are `<ruleset name>/<rule type>` from
 * `platform/baseline/github/ruleset-*.json`.
 */
export const BASELINE_SECURITY_FLOOR = {
  paths: [
    ".github/workflows/secret-scan.yml",
    ".github/workflows/security-scans.yml",
    ".github/workflows/security-review.yml",
  ],
  // required_status_checks and pull_request too: without them the floor workflows still run but
  // no longer gate a merge. Single checks drop only through an off (non-floor) workflow.
  rules: [
    "protect-main/deletion",
    "protect-main/non_fast_forward",
    "protect-main/code_scanning",
    "protect-main/required_status_checks",
    "protect-main/pull_request",
  ],
} as const satisfies { paths: readonly string[]; rules: readonly string[] };

/**
 * The required checks (`ruleset-main.json` contexts) each managed workflow reports. Turning a
 * workflow off drops these from the project's ruleset; keeping it local keeps them required. A
 * test checks this against the manifest and the ruleset, so a new required check fails CI until
 * it is mapped here.
 */
export const BASELINE_WORKFLOW_CHECKS: Readonly<Record<string, readonly string[]>> = {
  ".github/workflows/ci.yml": ["check"],
  ".github/workflows/security-scans.yml": ["codeql", "scans"],
  ".github/workflows/security-review.yml": ["security-review"],
  ".github/workflows/adversarial-review.yml": ["adversarial-review"],
  ".github/workflows/release-note.yml": ["release-note"],
  ".github/workflows/e2e.yml": ["e2e"],
};

/** The longest an automatic-update pause may run (ADR-0217): it never silently becomes forever. */
export const BASELINE_PAUSE_MAX_DAYS = 90;

/** The manifest fields the resolver reads (`platform/baseline/manifest.json`). */
export interface BaselineManifestView {
  managed: readonly { path: string }[];
  lines?: readonly { path: string }[];
}

export interface ResolvedBaseline {
  /** Manifest paths the platform files write and check (state follow). */
  write: string[];
  /** Paths not counted as drift and never written: off and keep-local. */
  notDrift: string[];
  off: string[];
  keptLocal: { path: string; keptAtVersion: string | null }[];
  /** Required checks to drop from the project's ruleset: those of off workflows. */
  droppedChecks: string[];
  /** AI-795: the project's own checks (`ci-project.yml` jobs) its main ruleset requires too. */
  addedChecks: string[];
  /** Ruleset rules (`<ruleset>/<type>`) to leave out, and to leave as the repo has them. */
  rulesOff: string[];
  rulesKeptLocal: string[];
  /** Stored deviations on the security floor, ignored (followed). Shown as a warning. */
  floorIgnored: string[];
  /** Stored paths no longer in the manifest, ignored. */
  stale: string[];
}

const isFloorPath = (path: string) =>
  (BASELINE_SECURITY_FLOOR.paths as readonly string[]).includes(path);
const isFloorRule = (rule: string) =>
  (BASELINE_SECURITY_FLOOR.rules as readonly string[]).includes(rule);

/** Every configurable manifest path (platform-owned files and required-lines files), once each. */
export function baselinePaths(manifest: BaselineManifestView): string[] {
  return [...new Set([...manifest.managed, ...(manifest.lines ?? [])].map((e) => e.path))];
}

/** What a project's baseline is, from the manifest and its config (null = follow everything). */
export function resolveBaseline(
  manifest: BaselineManifestView,
  config: BaselineConfig | null,
): ResolvedBaseline {
  const items = config?.items ?? {};
  const rules = config?.rules ?? {};
  const paths = baselinePaths(manifest);
  const known = new Set(paths);
  const out: ResolvedBaseline = {
    write: [],
    notDrift: [],
    off: [],
    keptLocal: [],
    droppedChecks: [],
    addedChecks: [...(config?.requiredChecks ?? [])],
    rulesOff: [],
    rulesKeptLocal: [],
    floorIgnored: [],
    stale: Object.keys(items)
      .filter((p) => !known.has(p))
      .sort(),
  };
  for (const path of paths) {
    const setting = items[path];
    const state = setting?.state ?? "follow";
    if (state !== "follow" && isFloorPath(path)) out.floorIgnored.push(path);
    if (state === "follow" || isFloorPath(path)) {
      out.write.push(path);
      continue;
    }
    out.notDrift.push(path);
    if (state === "off") {
      out.off.push(path);
      out.droppedChecks.push(...(BASELINE_WORKFLOW_CHECKS[path] ?? []));
    } else {
      out.keptLocal.push({ path, keptAtVersion: setting?.keptAtVersion ?? null });
    }
  }
  for (const [rule, setting] of Object.entries(rules).sort(([a], [b]) => a.localeCompare(b))) {
    if (setting.state === "follow") continue;
    if (isFloorRule(rule)) out.floorIgnored.push(rule);
    else if (setting.state === "off") out.rulesOff.push(rule);
    else out.rulesKeptLocal.push(rule);
  }
  return out;
}

/**
 * The ruleset's required checks for a project: the platform files', minus those of off workflows,
 * then the project's own (AI-795).
 */
export function projectRequiredChecks(checks: readonly string[], resolved: ResolvedBaseline) {
  const dropped = new Set(resolved.droppedChecks);
  const platform = checks.filter((c) => !dropped.has(c));
  const have = new Set(platform);
  return [...platform, ...resolved.addedChecks.filter((c) => !have.has(c))];
}

/** One mirrored override in `.andy/baseline.json` (AI-585): Andy's state and reason, as data. */
export interface BaselineOverride {
  state: "off" | "keep-local";
  reason: string | null;
}

/** What the update PR writes into `.andy/baseline.json` `overrides`: null when nothing deviates. */
export interface BaselineOverrides {
  paths: Record<string, BaselineOverride>;
  rules: Record<string, BaselineOverride>;
  /** AI-795: the project's own required checks; absent when it names none. */
  requiredChecks?: string[];
}

/**
 * The resolved deviations to mirror into the repo's record (AI-585, ADR-0217 "Recording"), keys
 * sorted so equal configs give equal text. Only what applies: floor and stale entries are left
 * out. Visible in git; nothing reads it back (the control plane's config is the only source).
 */
export function baselineOverrides(
  resolved: ResolvedBaseline,
  config: BaselineConfig | null,
): BaselineOverrides | null {
  const pick = (ids: string[], from: Record<string, BaselineItemSetting>) =>
    Object.fromEntries(
      [...ids].sort().flatMap((id) => {
        const s = from[id];
        return s && s.state !== "follow" ? [[id, { state: s.state, reason: s.reason }]] : [];
      }),
    ) as Record<string, BaselineOverride>;
  const paths = pick([...resolved.notDrift], config?.items ?? {});
  const rules = pick([...resolved.rulesOff, ...resolved.rulesKeptLocal], config?.rules ?? {});
  const checks = [...resolved.addedChecks];
  if (Object.keys(paths).length === 0 && Object.keys(rules).length === 0 && checks.length === 0)
    return null;
  return checks.length > 0 ? { paths, rules, requiredChecks: checks } : { paths, rules };
}

/** Whether automatic update PRs wait at `now`. */
export function autoUpdatePaused(config: BaselineConfig | null, now: Date): boolean {
  const until = config?.autoUpdatePausedUntil;
  return until != null && Date.parse(until) > now.getTime();
}

export interface BaselineChange {
  actor: EventActor;
  now: Date;
}

export interface SetBaselineItem {
  state: BaselineItemState;
  reason?: string | null;
  keptAtVersion?: string | null;
}

function empty(projectId: string, now: Date): BaselineConfig {
  return BaselineConfig.parse({ projectId, updatedAt: now.toISOString() });
}

function setting(
  input: SetBaselineItem,
  what: string,
  floor: boolean,
  { actor, now }: BaselineChange,
): BaselineItemSetting | null {
  if (input.state === "follow") return null;
  if (floor) {
    throw new DomainError(
      "forbidden",
      `${what} is on the security floor and always follows the platform files`,
    );
  }
  const reason = BaselineReason.safeParse(input.reason ?? "");
  if (!reason.success) {
    throw new DomainError(
      "invalid_field",
      `${input.state} needs a reason (at most 500 characters)`,
    );
  }
  const keptAtVersion = input.state === "keep-local" ? (input.keptAtVersion ?? null) : null;
  if (keptAtVersion !== null && !/^[0-9a-f]{7,40}$/.test(keptAtVersion)) {
    throw new DomainError(
      "invalid_field",
      "keptAtVersion is a commit SHA (7 to 40 hex characters)",
    );
  }
  return {
    state: input.state,
    reason: reason.data,
    keptAtVersion,
    updatedAt: now.toISOString(),
    updatedBy: actor,
  };
}

function capped(count: number, max: number, what: string): void {
  if (count > max) {
    throw new DomainError("invalid_field", `at most ${max} ${what} deviations per project`);
  }
}

function save(
  config: BaselineConfig,
  key: "items" | "rules",
  id: string,
  next: BaselineItemSetting | null,
  now: Date,
): BaselineConfig {
  const map = { ...config[key] };
  if (next) map[id] = next;
  else delete map[id];
  capped(Object.keys(map).length, BASELINE_CONFIG_LIMITS[key], key);
  return BaselineConfig.parse({ ...config, [key]: map, updatedAt: now.toISOString() });
}

/**
 * Sets one manifest path's state; `follow` removes the entry. Refuses a path the manifest
 * doesn't have, a security-floor path set off or keep-local, and a deviation with no reason.
 */
export function setBaselineItem(
  projectId: string,
  config: BaselineConfig | null,
  manifest: BaselineManifestView,
  path: string,
  input: SetBaselineItem,
  change: BaselineChange,
): BaselineConfig {
  requireCan(change.actor, "change_baseline_config", projectId);
  const current = config ?? empty(projectId, change.now);
  if (input.state !== "follow" && !baselinePaths(manifest).includes(path)) {
    throw new DomainError("invalid_field", `${path} isn't a platform file`);
  }
  return save(current, "items", path, setting(input, path, isFloorPath(path), change), change.now);
}

/**
 * Sets one ruleset rule's state (`<ruleset>/<type>`, from `knownRules`); `follow` removes it.
 * Same refusals as `setBaselineItem`.
 */
export function setBaselineRule(
  projectId: string,
  config: BaselineConfig | null,
  knownRules: readonly string[],
  rule: string,
  input: SetBaselineItem,
  change: BaselineChange,
): BaselineConfig {
  requireCan(change.actor, "change_baseline_config", projectId);
  const current = config ?? empty(projectId, change.now);
  if (input.state !== "follow" && !knownRules.includes(rule)) {
    throw new DomainError("invalid_field", `${rule} isn't a platform ruleset rule`);
  }
  const next = setting({ ...input, keptAtVersion: null }, rule, isFloorRule(rule), change);
  return save(current, "rules", rule, next, change.now);
}

/**
 * Marks a catch-up (an id from `knownCatchUps`, `platform/baseline/catch-up.json`) "not for this
 * project" with a reason, or (reason null) clears that.
 */
export function setCatchUpSkip(
  projectId: string,
  config: BaselineConfig | null,
  knownCatchUps: readonly string[],
  catchUpId: string,
  reason: string | null,
  { actor, now }: BaselineChange,
): BaselineConfig {
  requireCan(actor, "change_baseline_config", projectId);
  const current = config ?? empty(projectId, now);
  const skips = { ...current.catchUpSkips };
  if (reason === null) delete skips[catchUpId];
  else {
    if (!knownCatchUps.includes(catchUpId)) {
      throw new DomainError("invalid_field", `${catchUpId} isn't a platform manual update`);
    }
    const parsed = BaselineReason.safeParse(reason);
    if (!parsed.success) {
      throw new DomainError("invalid_field", "a skipped manual update needs a reason");
    }
    skips[catchUpId] = { reason: parsed.data, updatedAt: now.toISOString(), updatedBy: actor };
    capped(Object.keys(skips).length, BASELINE_CONFIG_LIMITS.catchUpSkips, "manual update skip");
  }
  return BaselineConfig.parse({ ...current, catchUpSkips: skips, updatedAt: now.toISOString() });
}

/**
 * AI-795: sets the project's own required checks, the whole list in order (empty clears it).
 * Refuses, naming the problem: a name that is empty or malformed, one named twice, one the
 * platform's main ruleset already requires (`platformChecks`, every context in
 * `ruleset-main.json`: a project adds checks, never renames or doubles a platform one), and more
 * than the cap.
 */
export function setBaselineRequiredChecks(
  projectId: string,
  config: BaselineConfig | null,
  platformChecks: readonly string[],
  checks: readonly string[],
  { actor, now }: BaselineChange,
): BaselineConfig {
  requireCan(actor, "change_baseline_config", projectId);
  const current = config ?? empty(projectId, now);
  const max = BASELINE_CONFIG_LIMITS.requiredChecks;
  if (checks.length > max) {
    throw new DomainError("invalid_field", `at most ${max} project required checks`);
  }
  const seen = new Set<string>();
  const platform = new Set(platformChecks);
  for (const name of checks) {
    if (name.trim() === "") {
      throw new DomainError("invalid_field", "a required check needs a name");
    }
    if (!BaselineCheckName.safeParse(name).success) {
      throw new DomainError(
        "invalid_field",
        `"${name.slice(0, 100)}" isn't a check name: letters, digits, spaces and . _ - ( ) / : (at most 100 characters, no space at either end)`,
      );
    }
    if (seen.has(name)) throw new DomainError("invalid_field", `${name} is listed twice`);
    if (platform.has(name)) {
      throw new DomainError(
        "invalid_field",
        `${name} is a platform required check already; name a job from ci-project.yml`,
      );
    }
    seen.add(name);
  }
  return BaselineConfig.parse({
    ...current,
    requiredChecks: [...checks],
    updatedAt: now.toISOString(),
  });
}

/** Pauses automatic update PRs until `until` (in the future, at most 90 days), or resumes (null). */
export function setAutoUpdatePause(
  projectId: string,
  config: BaselineConfig | null,
  until: Date | null,
  { actor, now }: BaselineChange,
): BaselineConfig {
  requireCan(actor, "change_baseline_config", projectId);
  const current = config ?? empty(projectId, now);
  if (until) {
    const days = (until.getTime() - now.getTime()) / 86_400_000;
    if (!(days > 0) || days > BASELINE_PAUSE_MAX_DAYS) {
      throw new DomainError(
        "invalid_field",
        `a pause ends in the future, within ${BASELINE_PAUSE_MAX_DAYS} days`,
      );
    }
  }
  return BaselineConfig.parse({
    ...current,
    autoUpdatePausedUntil: until ? until.toISOString() : null,
    updatedAt: now.toISOString(),
  });
}
