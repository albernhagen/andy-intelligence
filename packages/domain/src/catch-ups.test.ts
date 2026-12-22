import { readFileSync } from "node:fs";
import {
  BaselineConfig,
  CatchUpManifest,
  InMemoryCatchUpLedger,
  InMemoryWorkTracker,
  type CatchUpEntry,
  type CatchUpFileCheck,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_CATCH_UP_DAILY_CAP,
  CATCH_UP_SWEEP_MAX,
  CATCH_UP_VIEW_TTL_MS,
  CatchUps,
  catchUpTicket,
} from "./catch-ups";
import { TicketService } from "./tickets";

/** AI-522: a catch-up ticket per entry and managed project, automatic by default, capped per day. */

const SOURCE = "albernhagen/andy-intelligence";
const REPO = "albernhagen/medi";

const entry = (id: string, over: Partial<CatchUpEntry> = {}): CatchUpEntry => ({
  id,
  title: `Adopt ${id}`,
  source: "AI-513",
  body: "Set isolate: false in vitest.config.ts.",
  acceptanceCriteria: ["vitest.config.ts sets isolate: false"],
  appliesIf: [],
  doneIf: [],
  ...over,
});

describe("catch-ups", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let ledger: InMemoryCatchUpLedger;
  let catchUps: CatchUps;
  let entries: CatchUpEntry[];
  /** `repo:path` → content. */
  let files: Map<string, string>;
  let failReads: boolean;
  let forgotten: string[];
  /** The project's manual update skips (AI-587): id → reason. */
  let skips: Record<string, string>;

  const later = (ms: number) => {
    clock += ms;
  };
  const holds = async (repo: string, c: CatchUpFileCheck) => {
    if (failReads) throw new Error("boom");
    const text = files.get(`${repo}:${c.path}`);
    return text !== undefined && (c.contains === undefined || text.includes(c.contains));
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = Date.parse("2026-12-04T10:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO] });
    await tracker.createProject({ name: "Andy", key: "AI", repos: [SOURCE] });
    const tickets = new TicketService(tracker, null, null, now);
    ledger = new InMemoryCatchUpLedger();
    entries = [entry("vitest-isolate")];
    files = new Map();
    failReads = false;
    forgotten = [];
    skips = {};
    const at = "2026-12-04T09:00:00.000Z";
    catchUps = new CatchUps(
      { manifest: async () => ({ entries }), holds, forget: (repo) => forgotten.push(repo) },
      tracker,
      tickets,
      ledger,
      SOURCE,
      now,
      {
        get: async (projectId) =>
          BaselineConfig.parse({
            projectId,
            updatedAt: at,
            catchUpSkips: Object.fromEntries(
              Object.entries(skips).map(([id, reason]) => [
                id,
                { reason, updatedAt: at, updatedBy: "user:u1" },
              ]),
            ),
          }),
      },
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAnEntry_WhenRead_ThenOneCatchUpTicketOpensInUpNext", async () => {
    const [v] = await catchUps.read("medi");
    expect(v).toMatchObject({ status: "ticketed", ticketKey: "MEDI-1", canStart: false });
    const [t] = await tracker.listTickets("medi");
    expect(t).toMatchObject({ title: "Manual update: Adopt vitest-isolate", type: "chore" });
    expect(t?.body).toContain(REPO);
    expect(t?.acceptanceCriteria).toEqual(["vitest.config.ts sets isolate: false"]);
    expect(t?.upNextAt).not.toBeNull();
  });

  it("GivenTheTicketExists_WhenReadAgainLater_ThenNoSecondTicket", async () => {
    await catchUps.read("medi");
    later(CATCH_UP_VIEW_TTL_MS + 1);
    const [v] = await catchUps.read("medi");
    expect(v?.ticketKey).toBe("MEDI-1");
    expect(await tracker.listTickets("medi")).toHaveLength(1);
  });

  it("GivenTheTicketEnded_WhenRead_ThenNoAutomaticRetryButStartIsOffered", async () => {
    await catchUps.read("medi");
    const [t] = await tracker.listTickets("medi");
    await tracker.updateTicket(
      "medi",
      t!.id,
      { stage: { to: "cancelled", forced: true, reason: "x" } },
      "user:u1",
    );
    later(CATCH_UP_VIEW_TTL_MS + 1);
    const [v] = await catchUps.read("medi");
    expect(v).toMatchObject({ status: "ticketed", canStart: true });
    expect(v?.note).toContain("Start manual update");
    expect(await tracker.listTickets("medi")).toHaveLength(1);
    const started = await catchUps.start("medi", "vitest-isolate", "user:u1");
    expect(started.ticketKey).toBe("MEDI-2");
  });

  it("GivenTheProjectSkipsIt_WhenRead_ThenSkippedWithTheReasonAndNoTicket", async () => {
    skips = { "vitest-isolate": "Medi runs its tests in isolation on purpose" };
    const [v] = await catchUps.read("medi");
    expect(v).toMatchObject({ status: "skipped", ticketKey: null, canStart: false });
    expect(v?.note).toBe("Skipped here: Medi runs its tests in isolation on purpose");
    expect(await tracker.listTickets("medi")).toHaveLength(0);
    await expect(catchUps.start("medi", "vitest-isolate", "user:u1")).rejects.toThrow(
      /skipped for this project/,
    );
    expect(await tracker.listTickets("medi")).toHaveLength(0);
  });

  it("GivenASkipIsRemoved_WhenReadWithinTheCache_ThenItsTicketOpens", async () => {
    skips = { "vitest-isolate": "not yet" };
    expect((await catchUps.read("medi"))[0]?.status).toBe("skipped");
    skips = {};
    const [v] = await catchUps.read("medi");
    expect(v).toMatchObject({ status: "ticketed", ticketKey: "MEDI-1" });
  });

  it("GivenAnOpenTicket_WhenSkippedLater_ThenItStaysTicketed", async () => {
    await catchUps.read("medi");
    skips = { "vitest-isolate": "changed our mind" };
    const [v] = await catchUps.read("medi");
    expect(v).toMatchObject({ status: "ticketed", ticketKey: "MEDI-1" });
  });

  it("GivenTheConfigStoreFails_WhenRead_ThenTheReadFailsAndNoTicketOpens", async () => {
    const failing = new CatchUps(
      { manifest: async () => ({ entries }), holds },
      tracker,
      new TicketService(tracker, null, null, () => new Date(clock)),
      ledger,
      SOURCE,
      () => new Date(clock),
      {
        get: async () => {
          throw new Error("firestore down");
        },
      },
    );
    await expect(failing.read("medi")).rejects.toThrow("firestore down");
    await expect(failing.start("medi", "vitest-isolate", "user:u1")).rejects.toThrow(
      "firestore down",
    );
    expect(await tracker.listTickets("medi")).toHaveLength(0);
    expect(await failing.sweep()).toBe(1); // the sweep logs it and goes on
  });

  it("GivenTheSourceOnlyProject_WhenRead_ThenNoCatchUps", async () => {
    expect(await catchUps.read("ai")).toEqual([]);
    expect(await tracker.listTickets("ai")).toHaveLength(0);
  });

  it("GivenADoneIfCheckHolds_WhenRead_ThenDoneAndNoTicket", async () => {
    entries = [entry("e", { doneIf: [{ path: "vitest.config.ts", contains: "isolate: false" }] })];
    files.set(`${REPO}:vitest.config.ts`, "test: { isolate: false }");
    const [v] = await catchUps.read("medi");
    expect(v).toMatchObject({ status: "done", canStart: false });
    expect(await tracker.listTickets("medi")).toHaveLength(0);
  });

  it("GivenAManualUpdateTicket_WhenAskedIfDone_ThenItsDoneCheckAnswers", async () => {
    entries = [entry("e", { doneIf: [{ path: "vitest.config.ts", contains: "isolate: false" }] })];
    await catchUps.read("medi");
    const [t] = await tracker.listTickets("medi");
    expect(await catchUps.doneFor("medi", t!.id)).toBe(false);
    files.set(`${REPO}:vitest.config.ts`, "test: { isolate: false }");
    expect(await catchUps.doneFor("medi", t!.id)).toBe(true);
    expect(await catchUps.doneFor("medi", "not-a-manual-update")).toBeNull();
    failReads = true;
    expect(await catchUps.doneFor("medi", t!.id)).toBeNull();
  });

  it("GivenATicketFromTheLedger_WhenAskedIfAManualUpdate_ThenTrueOnlyForIt", async () => {
    entries = [entry("e")];
    await catchUps.read("medi");
    const [t] = await tracker.listTickets("medi");
    expect(await catchUps.isManualUpdate("medi", t!.id)).toBe(true);
    expect(await catchUps.isManualUpdate("medi", "not-a-manual-update")).toBe(false);
    expect(t?.body).toContain('"Already present:"');
  });

  it("GivenNoAppliesIfMatch_WhenRead_ThenNotApplicable", async () => {
    entries = [entry("e", { appliesIf: [{ path: "vitest.config.ts" }] })];
    const [v] = await catchUps.read("medi");
    expect(v?.status).toBe("not_applicable");
    await expect(catchUps.start("medi", "e", "user:u1")).rejects.toMatchObject({
      code: "not_acceptable",
    });
  });

  it("GivenAnAppliesIfMatch_WhenRead_ThenTicketed", async () => {
    entries = [entry("e", { appliesIf: [{ path: "vitest.config.ts" }] })];
    files.set(`${REPO}:vitest.config.ts`, "export default {}");
    expect((await catchUps.read("medi"))[0]?.status).toBe("ticketed");
  });

  it("GivenReposCantBeRead_WhenRead_ThenUnknownAndNoTicket", async () => {
    failReads = true;
    entries = [entry("e", { appliesIf: [{ path: "vitest.config.ts" }] })];
    const [v] = await catchUps.read("medi");
    expect(v?.status).toBe("unknown");
    expect(await tracker.listTickets("medi")).toHaveLength(0);
  });

  it("GivenAutoCatchUpOff_WhenRead_ThenPendingAndStartOpensIt", async () => {
    await tracker.updateProject("medi", { autoCatchUp: false });
    const [v] = await catchUps.read("medi");
    expect(v).toMatchObject({ status: "pending", canStart: true });
    expect(await tracker.listTickets("medi")).toHaveLength(0);
    const started = await catchUps.start("medi", "vitest-isolate", "user:u1");
    expect(started).toMatchObject({ status: "ticketed", ticketKey: "MEDI-1" });
    await expect(catchUps.start("medi", "vitest-isolate", "user:u1")).rejects.toMatchObject({
      code: "invalid_transition",
    });
  });

  it("GivenMoreEntriesThanTheCap_WhenRead_ThenOnlyTheCapOpensUntilADayPasses", async () => {
    entries = Array.from({ length: AUTO_CATCH_UP_DAILY_CAP + 1 }, (_, i) => entry(`e${i}`));
    const views = await catchUps.read("medi");
    expect(views.filter((v) => v.status === "ticketed")).toHaveLength(AUTO_CATCH_UP_DAILY_CAP);
    expect(views.at(-1)).toMatchObject({ status: "pending", canStart: true });
    later(24 * 60 * 60_000 + 1);
    expect((await catchUps.read("medi")).at(-1)?.status).toBe("ticketed");
  });

  it("GivenASweep_WhenRun_ThenEveryManagedProjectIsChecked", async () => {
    await tracker.createProject({ name: "Two", key: "TWO", repos: ["albernhagen/two"] });
    expect(await catchUps.sweep()).toBe(2);
    expect(await tracker.listTickets("two")).toHaveLength(1);
    expect(await tracker.listTickets("medi")).toHaveLength(1);
  });

  it("GivenTheSourcesMainMoved_WhenMoved_ThenManagedProjectsAreChecked", async () => {
    await catchUps.moved("ai");
    expect(await tracker.listTickets("medi")).toHaveLength(1);
    expect(await tracker.listTickets("ai")).toHaveLength(0);
  });

  it("GivenAManagedRepoMoved_WhenMoved_ThenItIsCheckedPastTheCache", async () => {
    entries = [entry("e", { appliesIf: [{ path: "vitest.config.ts" }] })];
    expect((await catchUps.read("medi"))[0]?.status).toBe("not_applicable");
    files.set(`${REPO}:vitest.config.ts`, "export default {}");
    await catchUps.moved("medi");
    expect(forgotten).toEqual([REPO]);
    expect(await tracker.listTickets("medi")).toHaveLength(1);
  });

  it("GivenMoreManagedProjectsThanTheSweepCap_WhenSwept_ThenTheRestAreLoggedAsSkipped", async () => {
    for (let i = 0; i < CATCH_UP_SWEEP_MAX; i++)
      await tracker.createProject({ name: `P${i}`, key: `P${i}`, repos: [`albernhagen/p${i}`] });
    expect(await catchUps.sweep()).toBe(CATCH_UP_SWEEP_MAX);
    const logged = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
    expect(logged.some((l) => l.includes("skipped projects past its cap"))).toBe(true);
  });

  it("GivenAnUnknownProject_WhenMoved_ThenNothingAndNoThrow", async () => {
    await expect(catchUps.moved("nope")).resolves.toBeUndefined();
  });

  it("GivenANonOwner_WhenStart_ThenRefused", async () => {
    await expect(catchUps.start("medi", "vitest-isolate", "agent:r1")).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("GivenAnUnknownEntry_WhenStart_ThenNotFound", async () => {
    await expect(catchUps.start("medi", "nope", "user:u1")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("GivenAnEntry_WhenTicketBuilt_ThenItNamesTheSourceAndRepos", () => {
    const t = catchUpTicket(entry("x"), ["a/b", "a/c"]);
    expect(t.body).toContain("AI-513");
    expect(t.body).toContain("a/b, a/c");
  });
});

describe("platform/baseline/catch-up.json", () => {
  it("GivenTheManifest_WhenParsed_ThenEveryEntryIsValidAndUnique", () => {
    const url = new URL("../../../platform/baseline/catch-up.json", import.meta.url);
    const parsed = CatchUpManifest.safeParse(JSON.parse(readFileSync(url, "utf8")));
    expect(parsed.error?.issues ?? []).toEqual([]);
  });
});
