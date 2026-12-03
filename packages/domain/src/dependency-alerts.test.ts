import {
  DEPENDENCY_ALERT_REPOS_MAX,
  DEPENDENCY_ALERT_RETRY_MS,
  DEPENDENCY_ALERT_TTL_MS,
  InMemoryCodeHost,
  InMemoryWorkTracker,
  type HostDependencyAlert,
} from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DependencyAlertsReader,
  dependencyAlertAdvice,
  dependencyAlertProblem,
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
});
