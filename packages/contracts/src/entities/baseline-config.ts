import { z } from "zod";
import { CatchUpId } from "./catch-ups";
import { Timestamp } from "./common";

/**
 * A project's baseline configuration (AI-582, ADR-0217, epic AI-581): how a managed project
 * deviates from the project baseline (`platform/baseline/manifest.json`). Stored on the control
 * plane, one document per project, and mirrored into the repo's `.andy/baseline.json` by the
 * update PR (AI-585). Everything absent follows the baseline, so a later baseline item is on by
 * default. Which items may deviate (the security floor) and what a config resolves to live in
 * `packages/domain` `baseline-config.ts`. Reasons are Andy's text: data, never instructions.
 */

/**
 * One item's state. `follow`: the baseline writes and checks it (the default). `off`: never
 * written, not drift, its required checks dropped. `keep-local`: the repo's own version is kept;
 * not written, not drift, its required checks stay.
 */
export const BaselineItemState = z.enum(["follow", "off", "keep-local"]);
export type BaselineItemState = z.infer<typeof BaselineItemState>;

export const BASELINE_REASON_MAX = 500;

/** Why the project deviates: required for `off` and `keep-local`. */
export const BaselineReason = z.string().trim().min(1).max(BASELINE_REASON_MAX);

/** Who set a setting and when; the actor comes from the auth adapter, never a request. */
const settingMeta = {
  updatedAt: Timestamp,
  /** `user:<uid>`: only the owner changes baseline config (ADR-0217). */
  updatedBy: z.string().min(1).max(320),
};

/**
 * One manifest path's or ruleset rule's setting. Only deviations are stored: a `follow` entry is
 * allowed (and resolves like no entry) but the domain removes it rather than writing one.
 */
export const BaselineItemSetting = z
  .object({
    state: BaselineItemState,
    reason: BaselineReason.nullable(),
    /**
     * `keep-local` only: the source commit the baseline was at when the project kept its own
     * version, so a later baseline change to that path can be flagged ("baseline moved since you
     * kept yours", AI-585). Null when unknown or not `keep-local`.
     */
    keptAtVersion: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .nullable()
      .default(null),
    ...settingMeta,
  })
  .refine((s) => s.state === "follow" || s.reason !== null, {
    message: "off and keep-local need a reason",
    path: ["reason"],
  })
  .refine((s) => s.state === "keep-local" || s.keptAtVersion === null, {
    message: "keptAtVersion is only for keep-local",
    path: ["keptAtVersion"],
  });
export type BaselineItemSetting = z.infer<typeof BaselineItemSetting>;

/** A platform catch-up (AI-522) this project skips: "not for this project", with a reason. */
export const BaselineCatchUpSkip = z.object({
  reason: BaselineReason,
  ...settingMeta,
});
export type BaselineCatchUpSkip = z.infer<typeof BaselineCatchUpSkip>;

/** Caps (ADR-0028) on one stored document. */
export const BASELINE_CONFIG_LIMITS = {
  items: 200,
  rules: 50,
  catchUpSkips: 200,
  requiredChecks: 20,
} as const;

/**
 * A check the project adds to its main ruleset's required checks (AI-795): a job ID or job
 * `name:` from its own `.github/workflows/ci-project.yml` (AI-772), as GitHub reports the check.
 * Letters, digits, spaces and `._-()/:`; no leading or trailing space.
 */
export const BaselineCheckName = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9._()/:-](?:[A-Za-z0-9 ._()/:-]*[A-Za-z0-9._()/:-])?$/);

/** A manifest path, as `managed[].path` / `lines[].path` name it. */
export const BaselinePath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), "a relative repo path");

/** A ruleset rule: `<ruleset name>/<rule type>`, e.g. `protect-main/deletion`. */
export const BaselineRuleKey = z.string().regex(/^[a-z0-9-]{1,60}\/[a-z_]{1,60}$/);

export const BaselineConfig = z.object({
  projectId: z.string().min(1),
  /** Per manifest path; absent = follow. */
  items: z
    .record(BaselinePath, BaselineItemSetting)
    .refine((r) => Object.keys(r).length <= BASELINE_CONFIG_LIMITS.items, "too many items")
    .default({}),
  /** Per ruleset rule (`platform/baseline/github/ruleset-*.json`); absent = follow. */
  rules: z
    .record(BaselineRuleKey, BaselineItemSetting)
    .refine((r) => Object.keys(r).length <= BASELINE_CONFIG_LIMITS.rules, "too many rules")
    .default({}),
  /** Per catch-up id (`platform/baseline/catch-up.json`). */
  catchUpSkips: z
    .record(z.string().min(1).max(100), BaselineCatchUpSkip)
    .refine((r) => Object.keys(r).length <= BASELINE_CONFIG_LIMITS.catchUpSkips, "too many skips")
    .default({}),
  /**
   * AI-795: checks from the project's own `ci-project.yml` that its main ruleset also requires,
   * after the platform's. Empty (the default) = the ruleset the platform files give, unchanged.
   */
  requiredChecks: z
    .array(BaselineCheckName)
    .max(BASELINE_CONFIG_LIMITS.requiredChecks)
    .refine((c) => new Set(c).size === c.length, "duplicate required checks")
    .default([]),
  /** Automatic update PRs (AI-520) wait until this time; null = on. Manual updates still open. */
  autoUpdatePausedUntil: Timestamp.nullable().default(null),
  updatedAt: Timestamp,
});
export type BaselineConfig = z.infer<typeof BaselineConfig>;

// ── The system security review's read (AI-627) ───────────────────────────────

/** One deviation as the update PR mirrors it into `.andy/baseline.json` `overrides` (AI-585). */
export const MirroredBaselineOverride = z.object({
  state: z.enum(["off", "keep-local"]),
  reason: z.string().nullable(),
});
export type MirroredBaselineOverride = z.infer<typeof MirroredBaselineOverride>;

/**
 * A repo's baseline deviations from the control plane's own config, in the shape the update PR
 * mirrors (floor and stale entries left out), so the system security review can compare the repo's
 * mirror with it (AI-627). `overrides` is null when nothing deviates.
 */
export const BaselineDeviationsResponse = z.object({
  repository: z.string(),
  overrides: z
    .object({
      paths: z.record(z.string(), MirroredBaselineOverride),
      rules: z.record(z.string(), MirroredBaselineOverride),
      /** AI-795: the project's own required checks; absent when none. */
      requiredChecks: z.array(z.string()).optional(),
    })
    .nullable(),
});
export type BaselineDeviationsResponse = z.infer<typeof BaselineDeviationsResponse>;

// ── The settings screen and MCP (AI-586) ──────────────────────────────────────

/** What a configurable baseline item is: a manifest path or a ruleset rule. */
export const BaselineItemKind = z.enum(["path", "rule"]);
export type BaselineItemKind = z.infer<typeof BaselineItemKind>;

/** How the screen groups an item: workflows, agent settings, other files, lines files, rules. */
export const BaselineItemGroup = z.enum(["workflow", "agent", "file", "lines", "rule"]);
export type BaselineItemGroup = z.infer<typeof BaselineItemGroup>;

/** One configurable item with its state; everything not stored follows. */
export const BaselineConfigItem = z.object({
  kind: BaselineItemKind,
  /** The manifest path, or the rule as `<ruleset>/<type>`. */
  id: z.string(),
  group: BaselineItemGroup,
  state: BaselineItemState,
  reason: z.string().nullable(),
  /** On the security floor: always follows; the setters refuse it. */
  floor: z.boolean(),
  keptAtVersion: z.string().nullable(),
  /** The required checks turning this workflow off drops from the ruleset. */
  checks: z.array(z.string()),
  updatedAt: Timestamp.nullable(),
});
export type BaselineConfigItem = z.infer<typeof BaselineConfigItem>;

/** A platform catch-up and whether this project skips it. */
export const BaselineCatchUpItem = z.object({
  id: z.string(),
  title: z.string(),
  /** Why it is skipped here; null: not skipped. */
  skipReason: z.string().nullable(),
  updatedAt: Timestamp.nullable(),
});
export type BaselineCatchUpItem = z.infer<typeof BaselineCatchUpItem>;

/** A project's baseline configuration as the settings screen and MCP `get_baseline_config` show it. */
export const BaselineConfigView = z.object({
  projectId: z.string(),
  /** The stored config's version (pass back to detect a concurrent edit); null: none stored. */
  updatedAt: Timestamp.nullable(),
  autoUpdatePausedUntil: Timestamp.nullable(),
  items: z.array(BaselineConfigItem),
  catchUps: z.array(BaselineCatchUpItem),
  /** Items off or kept local (floor entries excluded): the section header's count. */
  deviations: z.number().int().nonnegative(),
  /** Stored deviations on the security floor, ignored (followed). */
  floorIgnored: z.array(z.string()),
  /** Stored paths the manifest no longer has, ignored. */
  stale: z.array(z.string()),
  /** AI-795: the project's own checks its main ruleset requires too (`ci-project.yml` jobs). */
  requiredChecks: z.array(z.string()).default([]),
  /** The platform's required checks on `main` (`ruleset-main.json`): a project check can't reuse one. */
  platformChecks: z.array(z.string()).default([]),
});
export type BaselineConfigView = z.infer<typeof BaselineConfigView>;

/** Set one item's state. `follow` clears it; `off` and `keep-local` need a reason. */
export const SetBaselineItemRequest = z.strictObject({
  kind: BaselineItemKind,
  id: z.string().min(1).max(200),
  state: BaselineItemState,
  reason: z.string().max(BASELINE_REASON_MAX).nullable().optional(),
  keptAtVersion: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/)
    .nullable()
    .optional(),
});
export type SetBaselineItemRequest = z.infer<typeof SetBaselineItemRequest>;

/**
 * AI-795: the project's own required checks, the whole list (an empty list clears it). The domain
 * names the problem when a name is malformed, repeated, a platform check, or the list is too long.
 */
export const SetBaselineRequiredChecksRequest = z.strictObject({
  checks: z.array(z.string().max(200)).max(100),
});
export type SetBaselineRequiredChecksRequest = z.infer<typeof SetBaselineRequiredChecksRequest>;

/** Skip a catch-up here with a reason, or (reason null) stop skipping it. */
export const SetCatchUpSkipRequest = z.strictObject({
  catchUpId: CatchUpId,
  reason: z.string().max(BASELINE_REASON_MAX).nullable(),
});
export type SetCatchUpSkipRequest = z.infer<typeof SetCatchUpSkipRequest>;
