import {
  InMemoryDependencyBumpLedger,
  InMemoryWorkTracker,
  type DependencyAlert,
  type DependencyAlerts,
  type Ticket,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUMP_MOVES_MS, BumpingAlerts } from "./bumping-alerts";
import { groupDependencyAlerts } from "./dependency-alerts";

const alert = (pkg: string, over: Partial<DependencyAlert> = {}): DependencyAlert => ({
  number: 17,
  url: "https://github.com/acme/app/security/dependabot/17",
  severity: "high",
  packageName: pkg,
  ecosystem: "npm",
  manifestPath: "pnpm-lock.yaml",
  advisoryId: "GHSA-aaaa-bbbb-cccc",
  cveId: null,
  summary: "s",
  patchedVersion: "4.1.1",
  projectId: "ai",
  repo: "acme/app",
  headline: "h",
  nextStep: "n",
  ...over,
});

// AI-1460: an alert the platform is already fixing asks nothing of Andy.
describe("BumpingAlerts", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let ledger: InMemoryDependencyBumpLedger;
  let listed: DependencyAlert[];
  let ticket: Ticket;

  const read = async () => {
    const all: DependencyAlerts = {
      alerts: listed,
      groups: groupDependencyAlerts(listed),
      problems: [],
      truncated: false,
    };
    const left = await new BumpingAlerts(tracker, ledger, () => new Date(clock))
      .leftOutOf({ read: async () => all })
      .read();
    expect(new Set(left.alerts.map((a) => a.packageName))).toEqual(
      new Set(left.groups.map((g) => g.packageName)),
    );
    return left.groups.map((g) => g.packageName);
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = Date.parse("2026-12-31T10:00:00.000Z");
    tracker = new InMemoryWorkTracker(() => new Date(clock));
    await tracker.createProject({ name: "AI", key: "AI", repos: ["acme/app"] });
    await tracker.updateProject("ai", {
      buildEnabled: true,
      autoBuild: true,
      defaultWorker: "agent",
    });
    ticket = await tracker.createTicket(
      "ai",
      {
        title: "Bump js-yaml",
        type: "chore",
        size: "S",
        sizeReason: "One package.",
        body: "Bump js-yaml to 4.1.1, which fixes every alert on it.",
        acceptanceCriteria: ["js-yaml is at 4.1.1 or later"],
      },
      "system",
    );
    await tracker.updateTicket("ai", ticket.id, { fields: { upNextRank: "m" } }, "system");
    ledger = new InMemoryDependencyBumpLedger();
    listed = [alert("js-yaml"), alert("undici", { number: 18 })];
    const groupId = groupDependencyAlerts(listed)[0]!.id;
    await ledger.update("ai", () => ({
      state: {
        bumps: [
          {
            groupId,
            fixVersion: "4.1.1",
            ticketId: ticket.id,
            ticketKey: ticket.key,
            startedBy: "auto",
            at: new Date(clock).toISOString(),
          },
        ],
      },
      result: null,
    }));
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenABumpIsMoving_WhenRead_ThenOnlyItsGroupIsLeftOut", async () => {
    expect(await read()).toEqual(["undici"]);
  });

  it("GivenTheBumpNeedsAndyOrClosed_WhenRead_ThenTheAlertShows", async () => {
    const set = (fields: object) => tracker.updateTicket("ai", ticket.id, { fields }, "system");
    await set({
      needsAttention: true,
      needsYouReason: {
        kind: "system",
        cause: "fix_cap",
        note: "n",
        at: new Date(clock).toISOString(),
      },
    });
    expect(await read()).toContain("js-yaml");
    await set({ needsAttention: false, archived: true });
    expect(await read()).toContain("js-yaml");
  });

  it("GivenAPausedProjectOrBuildsOff_WhenRead_ThenTheAlertShows", async () => {
    await tracker.updateProject("ai", { paused: true });
    expect(await read()).toContain("js-yaml");
    await tracker.updateProject("ai", { paused: false, buildEnabled: false });
    expect(await read()).toContain("js-yaml");
  });

  it("GivenNothingBuildsTheBumpOnItsOwn_WhenRead_ThenTheAlertShows", async () => {
    const set = (fields: object) => tracker.updateTicket("ai", ticket.id, { fields }, "system");
    await set({ upNextRank: null });
    expect(await read()).toContain("js-yaml");
    await set({ upNextRank: "m", overrides: { assignee: "session" } });
    expect(await read()).toContain("js-yaml");
    await set({ overrides: {} });
    expect(await read()).not.toContain("js-yaml");
    await tracker.updateProject("ai", { autoRefine: false });
    expect(await read()).toContain("js-yaml");
    await tracker.updateProject("ai", { autoRefine: true, autoBuild: false });
    expect(await read()).toContain("js-yaml");
    // Already being built, it moves whatever the project starts on its own.
    const stage = { to: "in_progress" as const, forced: true, reason: null };
    await tracker.updateTicket("ai", ticket.id, { stage }, "system");
    expect(await read()).not.toContain("js-yaml");
  });

  it("GivenAReadyBumpTheDispatcherSkips_WhenRead_ThenTheAlertShows", async () => {
    const set = (fields: object) => tracker.updateTicket("ai", ticket.id, { fields }, "system");
    const stage = { to: "ready" as const, forced: true, reason: null };
    await tracker.updateTicket("ai", ticket.id, { stage }, "system");
    expect(await read()).not.toContain("js-yaml");
    await set({ touches: ["template/infra/package.json"] });
    expect(await read()).toContain("js-yaml");
    await set({ touches: [], blockedBy: ["AI-999"] });
    expect(await read()).toContain("js-yaml");
    await set({ blockedBy: [], size: null });
    expect(await read()).toContain("js-yaml");
    await set({ size: "S", acceptanceCriteria: [] });
    expect(await read()).toContain("js-yaml");
  });

  it("GivenTheBumpTakesTooLong_WhenRead_ThenTheAlertShows", async () => {
    clock += BUMP_MOVES_MS;
    expect(await read()).toContain("js-yaml");
  });

  it("GivenTheBumpNoLongerFixesEveryAlert_WhenRead_ThenTheAlertShows", async () => {
    listed = [...listed, alert("js-yaml", { number: 19, patchedVersion: "4.2.0" })];
    expect(await read()).toContain("js-yaml");
    listed = [alert("js-yaml"), alert("js-yaml", { number: 20, patchedVersion: null })];
    expect(await read()).toContain("js-yaml");
  });

  it("GivenTheLedgerCantBeRead_WhenRead_ThenEveryAlertShows", async () => {
    vi.spyOn(ledger, "get").mockRejectedValue(new Error("store down"));
    expect(await read()).toEqual(["js-yaml", "undici"]);
  });
});
