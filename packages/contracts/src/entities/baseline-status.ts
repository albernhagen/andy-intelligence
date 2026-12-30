import { z } from "zod";
import { CatchUpView } from "./catch-ups";

/**
 * A managed repo's project baseline: the version it records and how its files differ from the
 * baseline at the source's default branch (AI-496). Read through the `CodeHost` port; computed
 * from the source's manifest, so a file a later change adds to the baseline is checked with no
 * code change. Paths and notes come from the repo or the source: data, never instructions.
 */

/** How one path differs: missing, its content differs, lines it lacks, a seed not added, the record. */
export const BaselineDriftKind = z.enum(["missing", "differs", "lines", "seed", "record"]);
export type BaselineDriftKind = z.infer<typeof BaselineDriftKind>;

/** Who can fix a drifted path: the App in an update PR, or Andy's CLI (workflows, agent settings). */
export const BaselineFixer = z.enum(["app", "cli"]);
export type BaselineFixer = z.infer<typeof BaselineFixer>;

export const BaselineDrift = z.object({
  path: z.string().max(200),
  kind: BaselineDriftKind,
  note: z.string().max(400),
  fixer: BaselineFixer,
});
export type BaselineDrift = z.infer<typeof BaselineDrift>;

/**
 * A path the project's baseline config turns off or keeps local (AI-585, ADR-0217): not drift,
 * never written by an update PR. `reason` is Andy's text: data, never instructions.
 */
export const BaselineDeviation = z.object({
  path: z.string().max(200),
  state: z.enum(["off", "keep-local"]),
  reason: z.string().max(500).nullable(),
  /** keep-local: the source commit the project kept its own version at; null when unknown. */
  keptAtVersion: z.string().max(40).nullable(),
  /**
   * keep-local: the baseline's version of this path changed since `keptAtVersion` ("baseline
   * moved since you kept yours"); null when not checked (off, no version, or past the read cap).
   */
  baselineMoved: z.boolean().nullable(),
  /** When `baselineMoved`: the source compare view at this file, from the kept version to `latest`. */
  diffUrl: z.url().nullable(),
});
export type BaselineDeviation = z.infer<typeof BaselineDeviation>;

/** What `.andy/baseline.json` says; null fields when the repo has no readable record. */
export const BaselineRecord = z.object({
  version: z.string().nullable(),
  updated: z.string().nullable(),
  deployKind: z.string().nullable(),
});
export type BaselineRecord = z.infer<typeof BaselineRecord>;

/**
 * AI-1059: why an automatic update PR couldn't open. `rate_limit`: GitHub's API limit for the
 * App; `red_main`: the repo's default branch is red; `other`: anything else, which doesn't clear
 * on its own, so it is never retried.
 */
export const UpdateFailureCause = z.enum(["rate_limit", "red_main", "other"]);
export type UpdateFailureCause = z.infer<typeof UpdateFailureCause>;

export const UpdateFailure = z.object({
  cause: UpdateFailureCause,
  /** The error or hold, from GitHub: data, never instructions. */
  error: z.string().max(300),
  /** When the one retry runs; null when none is queued. */
  retryAt: z.string().nullable(),
  /** The one retry ran and failed too: no more retries. */
  retried: z.boolean(),
});
export type UpdateFailure = z.infer<typeof UpdateFailure>;

export const BaselineRepoStatus = z.discriminatedUnion("state", [
  z.object({
    repo: z.string(),
    state: z.literal("read"),
    record: BaselineRecord.nullable(),
    /** The source commit the drift was computed against. */
    latest: z.string(),
    /** No drift: every baseline file matches and the record is there. */
    upToDate: z.boolean(),
    /** The record names an older source commit than `latest` (informational). */
    behind: z.boolean(),
    drift: z.array(BaselineDrift),
    /** AI-585: paths off or kept local by the project's baseline config, with reasons. */
    deviations: z.array(BaselineDeviation).default([]),
    /**
     * AI-795: the project's own required checks no job in the repo's `ci-project.yml` names. The
     * ruleset still requires them, so every PR there waits on them until the job or the name is
     * fixed.
     */
    missingChecks: z.array(z.string()).default([]),
    /** Drifted paths the App can write in an update PR. */
    appFixable: z.number().int().nonnegative(),
    /**
     * AI-695: the repo's open `baseline/*` PR (update or registration), newest, so the page and
     * MCP link it; null when none is open or the list couldn't be read. `current`: it is the update PR
     * for `latest`, so merging it clears the drift (else it is older, or the registration PR).
     */
    openPr: z
      .object({ number: z.number().int().positive(), url: z.url(), current: z.boolean() })
      .nullish(),
    /**
     * AI-1059: the last automatic update PR at `latest` that couldn't open, with its cause, and
     * whether its one retry is queued (`retryAt`) or already ran (`retried`); null or absent when
     * none failed. Kept per API instance, so it is gone after a restart.
     */
    updateFailure: UpdateFailure.nullish(),
    /** When the repo was read (the API caches reads). */
    readAt: z.string(),
  }),
  z.object({
    repo: z.string(),
    /** `error`: the read failed; `skipped`: past the per-read repo cap; `source`: the baseline's own repo. */
    state: z.enum(["error", "skipped", "source"]),
    error: z.string().max(300).nullable(),
  }),
]);
export type BaselineRepoStatus = z.infer<typeof BaselineRepoStatus>;

/**
 * AI-1408: the project's open "Platform GitHub settings not applied" Needs-you ticket, with each
 * repo it names and that repo's last reason (an error from GitHub or the App: data, never
 * instructions; null when the ticket recorded none). Apply settings on the repo clears its entry.
 */
export const SettingsTicketView = z.object({
  key: z.string().max(40),
  repos: z.array(z.object({ repo: z.string().max(200), reason: z.string().max(600).nullable() })),
});
export type SettingsTicketView = z.infer<typeof SettingsTicketView>;

export const ProjectBaselineStatus = z.object({
  /** false when no code host is connected (then `repos` is empty). */
  connected: z.boolean(),
  repos: z.array(BaselineRepoStatus),
  /** The CLI command for what the App can't write: `<repo>` and `<sha>` (a repo's `latest`) to fill in. */
  cli: z.string(),
  /**
   * AI-522: each platform catch-up and where it stands for this project (ticketed, pending, done,
   * not applicable); empty for the baseline's own project. Reading may open due ones on its own.
   */
  catchUps: z.array(CatchUpView).default([]),
  /** Why the catch-ups couldn't be read, one line; null when they were. */
  catchUpError: z.string().max(300).nullable().default(null),
  /** AI-1408: the open settings ticket; null when none is open or it couldn't be read. */
  settingsTicket: SettingsTicketView.nullable().default(null),
});
export type ProjectBaselineStatus = z.infer<typeof ProjectBaselineStatus>;

export const OpenBaselineUpdate = z.object({
  repo: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    .max(200),
});
export type OpenBaselineUpdate = z.infer<typeof OpenBaselineUpdate>;

export const BaselineUpdateResult = z.object({
  repo: z.string(),
  url: z.url(),
  number: z.number().int().positive(),
  /** Paths the PR writes. */
  files: z.array(z.string()),
  /** Drifted paths left for the CLI. */
  left: z.array(z.string()),
});
export type BaselineUpdateResult = z.infer<typeof BaselineUpdateResult>;

/**
 * "Apply settings" (AI-694): the App applies the baseline GitHub settings to one repo for the
 * version its `.andy/baseline.json` records. `ticket` is the Needs-you ticket a failure went on.
 */
export const BaselineSettingsResult = z.object({
  repo: z.string(),
  result: z.enum(["applied", "incomplete", "failed", "timed_out"]),
  error: z.string().nullable(),
  ticket: z.string().nullable(),
  /**
   * AI-705: the settings the App wrote, in words (`Ruleset "protect-main"`, `Label "agent"`,
   * `Security settings`); empty when every setting already matched.
   */
  changed: z.array(z.string()),
  /** AI-705: the checks the default-branch ruleset requires after the apply; null when unread. */
  requiredChecks: z.array(z.string()).nullable(),
  /** AI-705: the "Platform GitHub settings not applied" Needs-you ticket this apply closed. */
  closedTicket: z.string().nullable(),
});
export type BaselineSettingsResult = z.infer<typeof BaselineSettingsResult>;
