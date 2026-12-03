import { z } from "zod";

// ── Dependency alerts (read model) ───────────────────────────────────────────
// AI-498: open high and critical security alerts on a project repo's dependencies, in
// Needs-you and over MCP `list_needs_me`. Read from the code host on read, cached per repo.

/** At most this many repos are checked per read (ADR-0028); `truncated` says so. */
export const DEPENDENCY_ALERT_REPOS_MAX = 20;
/** At most this many open alerts are read per repo (one page; ADR-0028). */
export const DEPENDENCY_ALERTS_PER_REPO_MAX = 100;
/** A repo's alerts are read again at most this often per instance (ADR-0028). */
export const DEPENDENCY_ALERT_TTL_MS = 15 * 60_000;
/** A failed read, or no answer (no connection, App not installed), is reused this long (ADR-0028). */
export const DEPENDENCY_ALERT_RETRY_MS = 60_000;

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

export const DependencyAlerts = z.object({
  /** Critical first, then high; then by project, repo and alert number. */
  alerts: z.array(DependencyAlert),
  problems: z.array(DependencyAlertProblem),
  /** More than `DEPENDENCY_ALERT_REPOS_MAX` repos, or a repo past one page: some may be missing. */
  truncated: z.boolean(),
});
export type DependencyAlerts = z.infer<typeof DependencyAlerts>;

export const NO_DEPENDENCY_ALERTS: DependencyAlerts = {
  alerts: [],
  problems: [],
  truncated: false,
};
