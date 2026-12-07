import {
  type CodeHost,
  type DependencyAlert,
  type DependencyAlertGroup,
  type DependencyAlertListing,
  type DependencyAlertProblem,
  type DependencyAlertProblemKind,
  type DependencyAlerts,
  type DependencyAlertSource,
  type HostDependencyAlert,
  type ImageScanListing,
  type WorkTracker,
} from "@andy/contracts";

/**
 * Dependency alerts in Needs-you (AI-498): every project repo's open high and critical security
 * alerts, read from the code host. Each item says why and what to do (AI-473, ADR-0189). An
 * alert that closes on the host drops out on the next read after its repo's cache expires
 * (`DEPENDENCY_ALERT_TTL_MS`); nothing is stored. Caps (ADR-0028): `DEPENDENCY_ALERT_REPOS_MAX`
 * repos per read, one page per repo, one host read per repo per TTL per instance (a failure
 * or no answer: per `DEPENDENCY_ALERT_RETRY_MS`, so a blip or a new grant clears in a minute).
 * AI-618: the default branch's container image scan findings join them (`source: "image-scan"`),
 * read from main's `image-scan-packages` artifact with the same caps, as their own rows.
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
  groups: [],
  problems: [],
  truncated: false,
};

/** Where the App's alerts grant is given (runbook `github-app.md` §9). */
export const ALERTS_GRANT_RUNBOOK = "docs/runbooks/github-app.md §9";
/** Where the App's Actions grant is given, which reads image scan findings (AI-618). */
export const IMAGE_SCAN_GRANT_RUNBOOK = "docs/runbooks/github-app.md §12";

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** Trivy's package types for the image's OS packages, fixed by a base image or OS upgrade. */
const OS_PACKAGES = new Set([
  "alpine",
  "amazon",
  "azurelinux",
  "cbl-mariner",
  "centos",
  "chainguard",
  "debian",
  "photon",
  "redhat",
  "rocky",
  "alma",
  "suse",
  "ubuntu",
  "wolfi",
]);

/** How to fix an image finding on a package: the base image or OS upgrade, or the dependency. */
function imageFix(pkg: string, ecosystem: string, version: string | null): string {
  const to = version ? ` to ${version} or later` : "";
  return OS_PACKAGES.has(ecosystem)
    ? `Upgrade ${pkg}${to} in the image: a patched base image tag or digest, or the OS package upgrade in the Dockerfile. Main's next image scan clears it.`
    : `Bump ${pkg}${to} where the image gets it (the app's dependencies or a tool the Dockerfile installs). Main's next image scan clears it.`;
}

/** One alert's reason and action (AI-473): merge the security update PR, or bump or override. */
export function dependencyAlertAdvice(a: HostDependencyAlert): {
  headline: string;
  nextStep: string;
} {
  const severity = a.severity === "critical" ? "Critical" : "High";
  if (a.source === "image-scan") {
    return {
      headline: `${severity} image scan finding on ${a.packageName}: ${a.summary || a.advisoryId}`,
      nextStep: a.patchedVersion
        ? imageFix(a.packageName, a.ecosystem, a.patchedVersion)
        : `No fixed version of ${a.packageName} is published yet: replace it, or accept it in .github/trivyignore.yaml with a statement and an expiry.`,
    };
  }
  const headline = `${severity} security alert on ${a.packageName}: ${a.summary || a.advisoryId}`;
  const nextStep = a.patchedVersion
    ? `Merge Dependabot's security update PR for ${a.packageName}, or bump it to ${a.patchedVersion} or later (a package-manager override if it is a transitive dependency).`
    : `No fixed version of ${a.packageName} is published yet: remove or replace it, or dismiss the alert on GitHub with a reason if it doesn't reach your code.`;
  return { headline, nextStep };
}

/**
 * Compares two version strings by their numeric parts ("0.52.0" > "0.45.10"), ignoring a leading
 * "v"; a pre-release suffix sorts below its release. Good enough to pick the bump that clears
 * every alert on a package; not a full semver.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre] = v.trim().replace(/^v/i, "").split(/[-+]/, 2);
    return { parts: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre: pre ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre.localeCompare(y.pre);
}

/** The code host's open alerts for one package in a repo, where its security update PR shows. */
export function packageAlertsUrl(repo: string, packageName: string): string {
  const q = encodeURIComponent(`is:open package:${packageName}`);
  return `https://github.com/${repo}/security/dependabot?q=${q}`;
}

/**
 * One row per repo and package (AI-514): MEDI listed 9 rows for one golang.org/x/crypto bump.
 * Groups keep the order of their first alert (critical first); each says the one version that
 * clears them all, or what to do when some have no fix yet (AI-473).
 */
export function groupDependencyAlerts(alerts: readonly DependencyAlert[]): DependencyAlertGroup[] {
  const groups = new Map<string, { first: DependencyAlert; list: DependencyAlert[] }>();
  for (const a of alerts) {
    const image = a.source === "image-scan" ? "image:" : "";
    const id = `${a.projectId}:${a.repo.toLowerCase()}:${image}${a.ecosystem}:${a.packageName}`;
    const group = groups.get(id);
    if (group) group.list.push(a);
    else groups.set(id, { first: a, list: [a] });
  }
  return [...groups].map(([id, { first, list }]) => {
    const critical = list.filter((a) => a.severity === "critical").length;
    const severity = critical > 0 ? "critical" : "high";
    const fixes = list.flatMap((a) => (a.patchedVersion ? [a.patchedVersion] : []));
    const fixVersion = fixes.reduce<string | null>(
      (max, v) => (max === null || compareVersions(v, max) > 0 ? v : max),
      null,
    );
    const fixesAll = fixes.length === list.length;
    const { packageName: pkg, repo } = first;
    const source: DependencyAlertSource = first.source ?? "dependabot";
    const n = list.length;
    const high = n - critical;
    const parts = [critical > 0 && `${critical} critical`, high > 0 && `${high} high`];
    const what = source === "image-scan" ? "image scan findings" : "security alerts";
    const headline =
      n === 1 ? first.headline : `${n} ${what} on ${pkg}: ${parts.filter(Boolean).join(", ")}`;
    const bump = !fixVersion
      ? null
      : source === "image-scan"
        ? imageFix(pkg, first.ecosystem, fixVersion)
        : `Bump ${pkg} to ${fixVersion} or later${n > 1 && fixesAll ? ": that clears all " + n : ""} (merge Dependabot's security update PR if one is open, or a package-manager override if it is a transitive dependency).`;
    const nextStep = !bump
      ? first.nextStep
      : fixesAll
        ? bump
        : source === "image-scan"
          ? `${bump} Some findings have no fixed version yet: replace ${pkg}, or accept those in .github/trivyignore.yaml with a statement and an expiry.`
          : `${bump} Some alerts have no fixed version yet: replace ${pkg}, or dismiss those on GitHub with a reason if they don't reach your code.`;
    return {
      id,
      projectId: first.projectId,
      repo,
      source,
      packageName: pkg,
      ecosystem: first.ecosystem,
      severity,
      count: n,
      critical,
      fixVersion,
      fixesAll,
      headline,
      nextStep,
      url: source === "image-scan" ? first.url : packageAlertsUrl(repo, pkg),
      numbers: list.map((a) => a.number),
      bump: null,
      bumpNote: null,
      canStartBump: false,
    };
  });
}

/** A repo that couldn't be checked: why, and what to do (AI-473). */
export function dependencyAlertProblem(
  projectId: string,
  repo: string,
  kind: DependencyAlertProblemKind,
  source: DependencyAlertSource = "dependabot",
): DependencyAlertProblem {
  if (source === "image-scan") {
    const image: Record<DependencyAlertProblemKind, { headline: string; nextStep: string }> = {
      no_permission: {
        headline: `Can't read ${repo}'s image scan findings: the GitHub App lacks "Actions: read"`,
        nextStep: `Give the App Actions read and write and accept it on the installation (${IMAGE_SCAN_GRANT_RUNBOOK}).`,
      },
      alerts_off: { headline: `Image scan findings are off for ${repo}`, nextStep: "" },
      not_installed: {
        headline: `The GitHub App isn't installed on ${repo}`,
        nextStep: "Install the App on the repo (runbook github-app.md §3).",
      },
      read_failed: {
        headline: `Reading ${repo}'s image scan findings failed`,
        nextStep:
          "Nothing to do now: it's read again within a minute. If it keeps failing, check the API logs.",
      },
    };
    return { projectId, repo, source, kind, ...image[kind], url: null };
  }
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
  return { projectId, repo, source, kind, ...words[kind], url };
}

type Read = {
  at: number;
  listing: DependencyAlertListing | ImageScanListing | null | "failed";
};

type Host = Pick<CodeHost, "listDependencyAlerts"> &
  Partial<Pick<CodeHost, "listImageScanFindings">>;

/** A read listing is reused for the TTL; a failure or no answer is retried sooner. */
const ttlOf = (listing: Read["listing"]) =>
  listing === "failed" || listing === null ? DEPENDENCY_ALERT_RETRY_MS : DEPENDENCY_ALERT_TTL_MS;

export class DependencyAlertsReader {
  private readonly cache = new Map<string, Read>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "listProjects">,
    /** Null: no code host connected, nothing is listed. */
    private readonly host: Host | null,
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
    const readImage = host.listImageScanFindings?.bind(host);
    const listings = await Promise.all(
      checked.map(async (p) => ({
        ...p,
        listing: (await this.listing(p.repo, "dependabot", () =>
          host.listDependencyAlerts(p.repo),
        )) as DependencyAlertListing | null | "failed",
        image: readImage
          ? ((await this.listing(p.repo, "image-scan", () => readImage(p.repo))) as
              ImageScanListing | null | "failed")
          : null,
      })),
    );
    for (const { projectId: id, repo, listing, image } of listings) {
      // AI-618: main's image findings; an unknown repo already shows Dependabot's problem.
      if (image === "failed")
        problems.push(dependencyAlertProblem(id, repo, "read_failed", "image-scan"));
      else if (image?.status === "no_permission")
        problems.push(dependencyAlertProblem(id, repo, "no_permission", "image-scan"));
      else if (image?.status === "ok")
        for (const a of image.alerts) {
          if (a.severity !== "high" && a.severity !== "critical") continue;
          const b = { ...a, source: "image-scan" as const };
          alerts.push({ ...b, projectId: id, repo, ...dependencyAlertAdvice(b) });
        }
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
        (a.source ?? "dependabot").localeCompare(b.source ?? "dependabot") ||
        a.number - b.number,
    );
    return { alerts, groups: groupDependencyAlerts(alerts), problems, truncated };
  }

  /** The repo's listing: an answer reused for the TTL, a failure or no answer for a minute. */
  private async listing(
    repo: string,
    source: DependencyAlertSource,
    read: () => Promise<DependencyAlertListing | ImageScanListing | null>,
  ): Promise<Read["listing"]> {
    const key = `${source}:${repo.toLowerCase()}`;
    const at = this.now().getTime();
    const hit = this.cache.get(key);
    if (hit && at - hit.at < ttlOf(hit.listing)) return hit.listing;
    let listing: Read["listing"];
    try {
      listing = await read();
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "dependency alerts read failed",
          repo,
          source,
          error: String(err).slice(0, 300),
        }),
      );
      listing = "failed";
    }
    this.cache.set(key, { at, listing });
    return listing;
  }
}
