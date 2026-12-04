import { z } from "zod";
import { DependencyBumpView } from "../entities/dependency-bumps";

// ── Dependency alerts (read model) ───────────────────────────────────────────
// AI-498: open high and critical security alerts on a project repo's dependencies, in
// Needs-you and over MCP `list_needs_me`. Read from the code host on read, cached per repo.

export const DependencyAlertSeverity = z.enum(["low", "medium", "high", "critical"]);
export type DependencyAlertSeverity = z.infer<typeof DependencyAlertSeverity>;

/** One open alert as the code host reports it. Advisory text is untrusted: shown, never obeyed. */
export const HostDependencyAlert = z.object({
  /** The alert's number in its repo. */
  number: z.number().int().positive(),
  /** The alert's page on the code host. */
  url: z.url(),
  severity: DependencyAlertSeverity,
  packageName: z.string().min(1).max(300),
  /** The package ecosystem, e.g. `npm`. */
  ecosystem: z.string().max(50),
  /** The manifest that pulls it in, e.g. `pnpm-lock.yaml`. */
  manifestPath: z.string().max(500).nullable(),
  /** The advisory's id, e.g. `GHSA-xxxx-xxxx-xxxx`. */
  advisoryId: z.string().max(100),
  cveId: z.string().max(100).nullable(),
  /** The advisory's one-line summary. */
  summary: z.string().max(500),
  /** The first version that fixes it; null when none is published yet. */
  patchedVersion: z.string().max(100).nullable(),
});
export type HostDependencyAlert = z.infer<typeof HostDependencyAlert>;

/**
 * One repo's open high and critical alerts, or why they couldn't be read: `no_permission` (the
 * App lacks the alerts read grant) or `alerts_off` (the repo has alerts turned off).
 */
export const DependencyAlertListing = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    alerts: z.array(HostDependencyAlert),
    /** False when more than one page was open: some alerts are missing. */
    complete: z.boolean(),
  }),
  z.object({ status: z.literal("no_permission") }),
  z.object({ status: z.literal("alerts_off") }),
]);
export type DependencyAlertListing = z.infer<typeof DependencyAlertListing>;

/** A listed alert with its project and repo, the reason and the action (AI-473). */
export const DependencyAlert = HostDependencyAlert.extend({
  projectId: z.string(),
  repo: z.string(),
  /** Why it needs Andy, one line. */
  headline: z.string(),
  /** What to do: merge the security update PR, or bump or override the package. */
  nextStep: z.string(),
});
export type DependencyAlert = z.infer<typeof DependencyAlert>;

export const DependencyAlertProblemKind = z.enum([
  "no_permission",
  "alerts_off",
  "not_installed",
  "read_failed",
]);
export type DependencyAlertProblemKind = z.infer<typeof DependencyAlertProblemKind>;

/** A repo whose alerts couldn't be checked, with why and what to do (AI-473). */
export const DependencyAlertProblem = z.object({
  projectId: z.string(),
  repo: z.string(),
  kind: DependencyAlertProblemKind,
  headline: z.string(),
  nextStep: z.string(),
  /** Where to act: the settings page or runbook. */
  url: z.url().nullable(),
});
export type DependencyAlertProblem = z.infer<typeof DependencyAlertProblem>;

/**
 * One repo's open alerts on one package (AI-514): one inbox row, since one bump usually clears
 * them all. `fixVersion` is the highest first-fixed version among them; `fixesAll` is false when
 * some alert has no fixed version yet. `url` opens the repo's open alerts for that package on
 * the code host, where Dependabot's security update PR is linked.
 */
export const DependencyAlertGroup = z.object({
  /** Stable row id: project, repo, ecosystem and package. */
  id: z.string(),
  projectId: z.string(),
  repo: z.string(),
  packageName: z.string(),
  ecosystem: z.string(),
  /** The highest severity among them. */
  severity: DependencyAlertSeverity,
  count: z.number().int().positive(),
  critical: z.number().int().nonnegative(),
  fixVersion: z.string().nullable(),
  fixesAll: z.boolean(),
  /** Why it needs Andy, one line. */
  headline: z.string(),
  /** What to do: one bump, or what to do when no fix exists. */
  nextStep: z.string(),
  url: z.url(),
  /** Its alerts' numbers, in `alerts` order. */
  numbers: z.array(z.number().int().positive()),
  /** AI-518: the group's latest bump ticket, open or not; null when none was started. */
  bump: DependencyBumpView.nullable().default(null),
  /**
   * AI-518: why no bump started on its own (auto-bump off, the daily cap, no fix yet, the same
   * version already bumped), one line; null when one is open or nothing is in the way.
   */
  bumpNote: z.string().nullable().default(null),
  /** AI-518: a fix exists and no bump is open, so Start bump may start one by hand. */
  canStartBump: z.boolean().default(false),
});
export type DependencyAlertGroup = z.infer<typeof DependencyAlertGroup>;

export const DependencyAlerts = z.object({
  /** Critical first, then high; then by project, repo and alert number. */
  alerts: z.array(DependencyAlert),
  /** The same alerts per repo and package (AI-514), in the order of each group's first alert. */
  groups: z.array(DependencyAlertGroup).default([]),
  problems: z.array(DependencyAlertProblem),
  /** More repos than one read checks, or a repo past one page: some may be missing. */
  truncated: z.boolean(),
});
export type DependencyAlerts = z.infer<typeof DependencyAlerts>;
