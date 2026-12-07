import {
  InMemoryCodeHost,
  InMemoryWorkTracker,
  type DependencyAlert,
  type HostDependencyAlert,
} from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEPENDENCY_ALERT_REPOS_MAX,
  DEPENDENCY_ALERT_RETRY_MS,
  DEPENDENCY_ALERT_TTL_MS,
  DependencyAlertsReader,
  compareVersions,
  dependencyAlertAdvice,
  dependencyAlertProblem,
  groupDependencyAlerts,
  packageAlertsUrl,
} from "./dependency-alerts";

/** AI-498: open high and critical dependency alerts in Needs-you, each with why and what to do. */

const alert = (over: Partial<HostDependencyAlert> = {}): HostDependencyAlert => ({
  number: 7,
  url: "https://github.com/albernhagen/andy-intelligence/security/dependabot/7",
  severity: "high",
  packageName: "undici",
  ecosystem: "npm",
  manifestPath: "pnpm-lock.yaml",
  advisoryId: "GHSA-aaaa-bbbb-cccc",
  cveId: null,
  summary: "Request smuggling",
  patchedVersion: "7.1.2",
  ...over,
});

const install = (h: InMemoryCodeHost, fullName: string) =>
  h.install({
    fullName,
    defaultBranch: "main",
    private: false,
    url: `https://github.com/${fullName}`,
  });

describe("dependency alerts", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let host: InMemoryCodeHost;
  let reader: DependencyAlertsReader;
  const AI = "albernhagen/andy-intelligence";
  const MEDI = "albernhagen/medi";

  beforeEach(async () => {
    clock = Date.parse("2026-12-03T10:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    host = new InMemoryCodeHost();
    install(host, AI);
    install(host, MEDI);
    await tracker.createProject({ name: "AI", key: "AI", repos: [AI] });
    await tracker.createProject({ name: "Medi", key: "MEDI", repos: [MEDI] });
    reader = new DependencyAlertsReader(tracker, host, now);
  });

  it("GivenOpenAlertsInTwoProjects_WhenRead_ThenCriticalFirstWithReasonAndAction", async () => {
    host.dependencyAlerts.set(AI, { status: "ok", alerts: [alert()], complete: true });
    host.dependencyAlerts.set(MEDI, {
      status: "ok",
      alerts: [alert({ number: 3, severity: "critical", packageName: "lodash" })],
      complete: true,
    });
    const read = await reader.read();
    expect(read.alerts.map((a) => [a.repo, a.number, a.severity])).toEqual([
      [MEDI, 3, "critical"],
      [AI, 7, "high"],
    ]);
    expect(read.alerts[1]).toMatchObject({
      projectId: "ai",
      headline: "High security alert on undici: Request smuggling",
    });
    expect(read.alerts[1]!.nextStep).toMatch(/Merge Dependabot's security update PR.*7\.1\.2/);
    expect(read.problems).toEqual([]);
    expect(read.truncated).toBe(false);
  });

  it("GivenOneProject_WhenReadForIt_ThenOnlyItsReposAreChecked", async () => {
    await reader.read("medi");
    expect(host.dependencyAlertReads).toEqual([MEDI]);
  });

  it("GivenAnAlertCloses_WhenReadAfterTheTtl_ThenItLeavesWithoutManualAction", async () => {
    host.dependencyAlerts.set(AI, { status: "ok", alerts: [alert()], complete: true });
    expect((await reader.read()).alerts).toHaveLength(1);
    host.dependencyAlerts.set(AI, { status: "ok", alerts: [], complete: true });
    // Within the TTL: cached, no new host read.
    clock += DEPENDENCY_ALERT_TTL_MS - 1;
    expect((await reader.read()).alerts).toHaveLength(1);
    expect(host.dependencyAlertReads.filter((r) => r === AI)).toHaveLength(1);
    clock += 1;
    expect((await reader.read()).alerts).toEqual([]);
  });

  it("GivenLowAndMediumAlerts_WhenRead_ThenTheyAreLeftOut", async () => {
    host.dependencyAlerts.set(AI, {
      status: "ok",
      alerts: [alert({ severity: "low" }), alert({ number: 8, severity: "medium" })],
      complete: true,
    });
    expect((await reader.read()).alerts).toEqual([]);
  });

  it("GivenTheAppLacksTheGrant_WhenRead_ThenAProblemSaysWhatToGrant", async () => {
    host.dependencyAlerts.set(AI, { status: "no_permission" });
    host.dependencyAlerts.set(MEDI, { status: "alerts_off" });
    const { problems } = await reader.read();
    expect(problems.map((p) => [p.repo, p.kind])).toEqual([
      [AI, "no_permission"],
      [MEDI, "alerts_off"],
    ]);
    expect(problems[0]!.headline).toMatch(/Dependabot alerts: read/);
    expect(problems[0]!.nextStep).toMatch(/github-app\.md §9/);
    expect(problems[1]!.url).toBe(`https://github.com/${MEDI}/settings/security_analysis`);
  });

  it("GivenAReadFails_WhenRead_ThenAProblemIsListedAndOtherReposStillShow", async () => {
    host.dependencyAlerts.set(MEDI, { status: "ok", alerts: [alert()], complete: true });
    const failing = new InMemoryCodeHost();
    install(failing, AI);
    failing.failDependencyAlerts = new Error("boom");
    const mixed = new DependencyAlertsReader(
      tracker,
      {
        listDependencyAlerts: (repo) =>
          repo === AI ? failing.listDependencyAlerts(repo) : host.listDependencyAlerts(repo),
      },
      () => new Date(clock),
    );
    const read = await mixed.read();
    expect(read.problems.map((p) => p.kind)).toEqual(["read_failed"]);
    expect(read.alerts).toHaveLength(1);
    expect(read.groups.map((g) => g.numbers)).toEqual([[7]]);
  });

  it("GivenAFailedRead_WhenReadAfterAMinute_ThenItIsReadAgain", async () => {
    host.failDependencyAlerts = new Error("502");
    expect((await reader.read("ai")).problems.map((p) => p.kind)).toEqual(["read_failed"]);
    host.failDependencyAlerts = null;
    clock += DEPENDENCY_ALERT_RETRY_MS - 1;
    expect((await reader.read("ai")).problems).toHaveLength(1);
    clock += 1;
    expect((await reader.read("ai")).problems).toEqual([]);
    expect(host.dependencyAlertReads).toEqual([AI, AI]);
  });

  it("GivenARepoTheAppIsNotOn_WhenRead_ThenNotInstalled", async () => {
    await tracker.createProject({ name: "X", key: "X", repos: ["albernhagen/x"] });
    const { problems } = await reader.read("x");
    expect(problems.map((p) => p.kind)).toEqual(["not_installed"]);
  });

  it("GivenMoreReposThanTheCap_WhenRead_ThenOnlyTheCapIsCheckedAndTruncated", async () => {
    const repos = Array.from({ length: DEPENDENCY_ALERT_REPOS_MAX + 1 }, (_, i) => `o/r${i}`);
    repos.forEach((fullName) => install(host, fullName));
    await tracker.createProject({ name: "Big", key: "BIG", repos });
    const read = await reader.read("big");
    expect(host.dependencyAlertReads).toHaveLength(DEPENDENCY_ALERT_REPOS_MAX);
    expect(read.truncated).toBe(true);
  });

  it("GivenARepoPastOnePage_WhenRead_ThenTruncated", async () => {
    host.dependencyAlerts.set(AI, { status: "ok", alerts: [alert()], complete: false });
    expect((await reader.read("ai")).truncated).toBe(true);
  });

  it("GivenNoCodeHost_WhenRead_ThenNothingIsListed", async () => {
    expect(await new DependencyAlertsReader(tracker, null).read()).toEqual({
      alerts: [],
      groups: [],
      problems: [],
      truncated: false,
    });
  });

  it("GivenNoPatchedVersion_WhenAdvised_ThenTheActionIsReplaceOrDismiss", () => {
    const advice = dependencyAlertAdvice(alert({ severity: "critical", patchedVersion: null }));
    expect(advice.headline).toMatch(/^Critical/);
    expect(advice.nextStep).toMatch(/No fixed version/);
  });

  it("GivenEachProblemKind_WhenWorded_ThenItHasAHeadlineAndNextStep", () => {
    for (const kind of ["no_permission", "alerts_off", "not_installed", "read_failed"] as const) {
      const p = dependencyAlertProblem("ai", AI, kind);
      expect(p.headline.length).toBeGreaterThan(0);
      expect(p.nextStep.length).toBeGreaterThan(0);
    }
  });

  describe("main's image scan findings (AI-618)", () => {
    const RUN = `https://github.com/${AI}/actions/runs/9`;
    const finding = (over: Partial<HostDependencyAlert> = {}) =>
      alert({
        number: 1,
        url: RUN,
        packageName: "openssl",
        ecosystem: "debian",
        manifestPath: "installed 3.0.11-1~deb12u2",
        advisoryId: "CVE-2026-1",
        cveId: "CVE-2026-1",
        summary: "openssl flaw",
        patchedVersion: "3.0.15-1~deb12u1",
        source: "image-scan",
        ...over,
      });

    it("GivenFindingsOnMain_WhenRead_ThenTheyShowAsTheirOwnGroupWithFixAndRunLink", async () => {
      host.dependencyAlerts.set(AI, {
        status: "ok",
        alerts: [alert({ number: 1 })],
        complete: true,
      });
      host.imageScans.set(AI, {
        status: "ok",
        alerts: [finding(), finding({ number: 2, advisoryId: "CVE-2026-2", severity: "critical" })],
        runUrl: RUN,
        scannedAt: "2026-12-03T09:00:00.000Z",
      });
      const read = await reader.read();
      const image = read.groups.find((g) => g.source === "image-scan")!;
      expect(image).toMatchObject({
        id: `ai:${AI}:image:debian:openssl`,
        count: 2,
        severity: "critical",
        fixVersion: "3.0.15-1~deb12u1",
        url: RUN,
        headline: "2 image scan findings on openssl: 1 critical, 1 high",
      });
      expect(image.nextStep).toMatch(/patched base image.*Main's next image scan clears it/);
      // Dependabot's alert #1 and the image's finding 1 stay apart.
      expect(read.groups.find((g) => g.source === "dependabot")!.numbers).toEqual([1]);
      expect(read.alerts.filter((a) => a.number === 1)).toHaveLength(2);
    });

    it("GivenAnAppDependencyInTheImage_WhenGrouped_ThenItSaysToBumpTheDependency", () => {
      const [g] = groupDependencyAlerts([
        {
          ...finding({ ecosystem: "node-pkg", packageName: "undici" }),
          projectId: "ai",
          repo: AI,
          headline: "h",
          nextStep: "n",
        },
      ]);
      expect(g!.nextStep).toMatch(
        /^Bump undici to 3\.0\.15-1~deb12u1 or later where the image gets it/,
      );
    });

    it("GivenTheAppCantReadArtifacts_WhenRead_ThenAnImageScanProblemSaysWhatToGrant", async () => {
      host.imageScans.set(AI, { status: "no_permission" });
      const read = await reader.read("ai");
      expect(read.problems).toEqual([
        expect.objectContaining({
          source: "image-scan",
          kind: "no_permission",
          headline: expect.stringContaining('"Actions: read"'),
          nextStep: expect.stringContaining("github-app.md §12"),
        }),
      ]);
    });

    it("GivenNoScanOnMain_WhenRead_ThenNothingShows", async () => {
      const read = await reader.read("ai");
      expect(read.groups).toEqual([]);
      expect(read.problems).toEqual([]);
    });

    it("GivenTheImageReadFails_WhenReadAgain_ThenAProblemShowsAndItRetriesAfterAMinute", async () => {
      host.failImageScans = new Error("boom");
      const vi_ = await import("vitest");
      const log = vi_.vi.spyOn(console, "log").mockImplementation(() => {});
      expect((await reader.read("ai")).problems).toEqual([
        expect.objectContaining({ source: "image-scan", kind: "read_failed" }),
      ]);
      host.failImageScans = null;
      clock += DEPENDENCY_ALERT_RETRY_MS;
      expect((await reader.read("ai")).problems).toEqual([]);
      expect(host.imageScanReads).toEqual([AI, AI]);
      log.mockRestore();
    });

    it("GivenAProblemOfEachSource_WhenBuilt_ThenTheyCarryTheirSource", () => {
      expect(dependencyAlertProblem("ai", AI, "read_failed").source).toBe("dependabot");
      expect(dependencyAlertProblem("ai", AI, "read_failed", "image-scan").source).toBe(
        "image-scan",
      );
    });
  });
});

/** AI-514: one row per repo and package, with the one bump that clears them all. */
describe("grouped dependency alerts", () => {
  const listed = (over: Partial<HostDependencyAlert> & { repo?: string }): DependencyAlert => {
    const { repo = "albernhagen/medi", ...rest } = over;
    const a = alert({ packageName: "golang.org/x/crypto", ecosystem: "go", ...rest });
    return { ...a, projectId: "medi", repo, ...dependencyAlertAdvice(a) };
  };

  it("GivenNineAlertsOnOnePackage_WhenGrouped_ThenOneRowNamesTheBumpThatClearsAll", () => {
    const alerts = [
      ...[1, 2, 3, 4, 5, 6, 7].map((n) =>
        listed({ number: n, severity: "critical", patchedVersion: n === 3 ? "0.52.0" : "0.45.0" }),
      ),
      listed({ number: 8, patchedVersion: "0.31.0" }),
      listed({ number: 9, patchedVersion: "0.43.0" }),
    ];

    const [group, ...rest] = groupDependencyAlerts(alerts);

    expect(rest).toEqual([]);
    expect(group).toMatchObject({
      repo: "albernhagen/medi",
      packageName: "golang.org/x/crypto",
      severity: "critical",
      count: 9,
      critical: 7,
      fixVersion: "0.52.0",
      fixesAll: true,
      headline: "9 security alerts on golang.org/x/crypto: 7 critical, 2 high",
      numbers: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
    expect(group!.nextStep).toContain(
      "Bump golang.org/x/crypto to 0.52.0 or later: that clears all 9",
    );
    expect(group!.url).toBe(packageAlertsUrl("albernhagen/medi", "golang.org/x/crypto"));
  });

  it("GivenOneAlert_WhenGrouped_ThenItKeepsTheAlertsOwnHeadline", () => {
    const one = listed({ number: 4 });

    const [group] = groupDependencyAlerts([one]);

    expect(group).toMatchObject({ count: 1, severity: "high", headline: one.headline });
  });

  it("GivenTwoPackagesAndTwoRepos_WhenGrouped_ThenEachPairIsItsOwnRowInFirstAlertOrder", () => {
    const groups = groupDependencyAlerts([
      listed({ number: 1, severity: "critical" }),
      listed({ number: 2, packageName: "golang.org/x/net" }),
      listed({ number: 3, repo: "albernhagen/other" }),
      listed({ number: 4 }),
    ]);

    expect(groups.map((g) => [g.repo, g.packageName, g.numbers])).toEqual([
      ["albernhagen/medi", "golang.org/x/crypto", [1, 4]],
      ["albernhagen/medi", "golang.org/x/net", [2]],
      ["albernhagen/other", "golang.org/x/crypto", [3]],
    ]);
  });

  it("GivenSomeAlertsWithoutAFix_WhenGrouped_ThenItSaysToBumpAndToReplaceOrDismissTheRest", () => {
    const [partial] = groupDependencyAlerts([
      listed({ number: 1, patchedVersion: "0.52.0" }),
      listed({ number: 2, patchedVersion: null }),
    ]);
    const [none] = groupDependencyAlerts([listed({ number: 3, patchedVersion: null })]);

    expect(partial).toMatchObject({ fixVersion: "0.52.0", fixesAll: false });
    expect(partial!.nextStep).toContain("Some alerts have no fixed version yet");
    expect(none).toMatchObject({ fixVersion: null, fixesAll: false });
    expect(none!.nextStep).toContain("No fixed version");
  });

  it("GivenVersions_WhenCompared_ThenNumericPartsAndPreReleasesOrderThem", () => {
    expect(compareVersions("0.52.0", "0.45.10")).toBe(1);
    expect(compareVersions("v1.2", "1.2.0")).toBe(0);
    expect(compareVersions("1.2.0-rc.1", "1.2.0")).toBe(-1);
    expect(compareVersions("1.2.0", "1.2.0-rc.1")).toBe(1);
    expect(compareVersions("1.2.0-beta", "1.2.0-alpha")).toBe(1);
  });

  it("GivenAScopedPackage_WhenItsAlertsLinkIsBuilt_ThenTheQueryIsEncoded", () => {
    expect(packageAlertsUrl("o/r", "@scope/pkg")).toBe(
      "https://github.com/o/r/security/dependabot?q=is%3Aopen%20package%3A%40scope%2Fpkg",
    );
  });
});
