import {
  type CodeHost,
  type DependencyAlert,
  type DependencyAlertListing,
  type DependencyAlertProblem,
  type DependencyAlertProblemKind,
  type DependencyAlerts,
  type HostDependencyAlert,
  type WorkTracker,
} from "@andy/contracts";

/**
 * Dependency alerts in Needs-you (AI-498): every project repo's open high and critical security
 * alerts, read from the code host. Each item says why and what to do (AI-473, ADR-0189). An
 * alert that closes on the host drops out on the next read after its repo's cache expires
 * (`DEPENDENCY_ALERT_TTL_MS`); nothing is stored. Caps (ADR-0028): `DEPENDENCY_ALERT_REPOS_MAX`
 * repos per read, one page per repo, one host read per repo per TTL per instance (a failure
 * or no answer: per `DEPENDENCY_ALERT_RETRY_MS`, so a blip or a new grant clears in a minute).
 */

/** At most this many repos are checked per read (ADR-0028); `truncated` says so. */
export const DEPENDENCY_ALERT_REPOS_MAX = 20;
/** A repo's alerts are read again at most this often per instance (ADR-0028). */
export const DEPENDENCY_ALERT_TTL_MS = 15 * 60_000;
/** A failed read, or no answer (no connection, App not installed), is reused this long. */
export const DEPENDENCY_ALERT_RETRY_MS = 60_000;

/** Nothing listed: no code host, or where the reader isn't wired. */
export const NO_DEPENDENCY_ALERTS: DependencyAlerts = {
  alerts: [],
  problems: [],
  truncated: false,
};

/** Where the App's alerts grant is given (runbook `github-app.md` §9). */
export const ALERTS_GRANT_RUNBOOK = "docs/runbooks/github-app.md §9";

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** One alert's reason and action (AI-473): merge the security update PR, or bump or override. */
export function dependencyAlertAdvice(a: HostDependencyAlert): {
  headline: string;
  nextStep: string;
} {
  const severity = a.severity === "critical" ? "Critical" : "High";
  const headline = `${severity} security alert on ${a.packageName}: ${a.summary || a.advisoryId}`;
  const nextStep = a.patchedVersion
    ? `Merge Dependabot's security update PR for ${a.packageName}, or bump it to ${a.patchedVersion} or later (a package-manager override if it is a transitive dependency).`
    : `No fixed version of ${a.packageName} is published yet: remove or replace it, or dismiss the alert on GitHub with a reason if it doesn't reach your code.`;
  return { headline, nextStep };
}

/** A repo that couldn't be checked: why, and what to do (AI-473). */
export function dependencyAlertProblem(
  projectId: string,
  repo: string,
  kind: DependencyAlertProblemKind,
): DependencyAlertProblem {
  const words: Record<DependencyAlertProblemKind, { headline: string; nextStep: string }> = {
    no_permission: {
      headline: `Can't read ${repo}'s security alerts: the GitHub App lacks "Dependabot alerts: read"`,
      nextStep: `Grant it in the App's settings and accept it on the installation (${ALERTS_GRANT_RUNBOOK}).`,
    },
    alerts_off: {
      headline: `Dependabot alerts are off for ${repo}`,
      nextStep: "Turn on Dependabot alerts in the repo's Code security settings.",
    },
    not_installed: {
      headline: `The GitHub App isn't installed on ${repo}`,
      nextStep: "Install the App on the repo (runbook github-app.md §3).",
    },
    read_failed: {
      headline: `Reading ${repo}'s security alerts failed`,
      nextStep:
        "Nothing to do now: it's read again within a minute. If it keeps failing, check the API logs.",
    },
  };
  const url =
    kind === "alerts_off" || kind === "not_installed"
      ? `https://github.com/${repo}/settings/security_analysis`
      : null;
  return { projectId, repo, kind, ...words[kind], url };
}

type Read = { at: number; listing: DependencyAlertListing | null | "failed" };

/** A read listing is reused for the TTL; a failure or no answer is retried sooner. */
const ttlOf = (listing: Read["listing"]) =>
  listing === "failed" || listing === null ? DEPENDENCY_ALERT_RETRY_MS : DEPENDENCY_ALERT_TTL_MS;

export class DependencyAlertsReader {
  private readonly cache = new Map<string, Read>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "listProjects">,
    /** Null: no code host connected, nothing is listed. */
    private readonly host: Pick<CodeHost, "listDependencyAlerts"> | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Every project's open high and critical alerts, or one project's. */
  async read(projectId?: string): Promise<DependencyAlerts> {
    const host = this.host;
    if (!host) return NO_DEPENDENCY_ALERTS;
    const projects = (await this.tracker.listProjects()).filter(
      (p) => !projectId || p.id === projectId,
    );
    const pairs = projects.flatMap((p) => p.repos.map((repo) => ({ projectId: p.id, repo })));
    const checked = pairs.slice(0, DEPENDENCY_ALERT_REPOS_MAX);
    let truncated = pairs.length > checked.length;
    const alerts: DependencyAlert[] = [];
    const problems: DependencyAlertProblem[] = [];
    const listings = await Promise.all(
      checked.map(async (p) => ({ ...p, listing: await this.listing(host, p.repo) })),
    );
    for (const { projectId: id, repo, listing } of listings) {
      if (listing === "failed") problems.push(dependencyAlertProblem(id, repo, "read_failed"));
      else if (listing === null) problems.push(dependencyAlertProblem(id, repo, "not_installed"));
      else if (listing.status !== "ok")
        problems.push(dependencyAlertProblem(id, repo, listing.status));
      else {
        if (!listing.complete) truncated = true;
        for (const a of listing.alerts) {
          if (a.severity !== "high" && a.severity !== "critical") continue;
          alerts.push({ ...a, projectId: id, repo, ...dependencyAlertAdvice(a) });
        }
      }
    }
    alerts.sort(
      (a, b) =>
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
        a.projectId.localeCompare(b.projectId) ||
        a.repo.localeCompare(b.repo) ||
        a.number - b.number,
    );
    return { alerts, problems, truncated };
  }

  /** The repo's listing: an answer reused for the TTL, a failure or no answer for a minute. */
  private async listing(
    host: Pick<CodeHost, "listDependencyAlerts">,
    repo: string,
  ): Promise<Read["listing"]> {
    const key = repo.toLowerCase();
    const at = this.now().getTime();
    const hit = this.cache.get(key);
    if (hit && at - hit.at < ttlOf(hit.listing)) return hit.listing;
    let listing: Read["listing"];
    try {
      listing = await host.listDependencyAlerts(repo);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "dependency alerts read failed",
          repo,
          error: String(err).slice(0, 300),
        }),
      );
      listing = "failed";
    }
    this.cache.set(key, { at, listing });
    return listing;
  }
}
