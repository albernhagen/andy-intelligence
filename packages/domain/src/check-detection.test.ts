import {
  DEFAULT_CHECK_COMMANDS,
  GO_CHECK_COMMANDS,
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  checksRunOf,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checksFromRootFiles, detectChecks, detectionFresh } from "./check-detection";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

/** AI-685: a project with no check commands runs what its repo's root files call for. */

const REPO = {
  fullName: "albernhagen/trail-log",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/trail-log",
};
const NOW = new Date("2026-12-20T12:00:00.000Z");
const GO = [...GO_CHECK_COMMANDS];
const PNPM = [...DEFAULT_CHECK_COMMANDS];

describe("checksFromRootFiles", () => {
  it("GivenGoMod_WhenDetected_ThenGoVetTestAndBuild", () => {
    expect(checksFromRootFiles(["README.md", "go.mod", "go.sum"])).toEqual(GO);
  });

  it("GivenAPnpmLockfileOrPackageJson_WhenDetected_ThenThePnpmScripts", () => {
    expect(checksFromRootFiles(["pnpm-lock.yaml"])).toEqual(PNPM);
    expect(checksFromRootFiles(["package.json"])).toEqual(PNPM);
  });

  it("GivenBoth_WhenDetected_ThenGoFirstThenPnpm", () => {
    expect(checksFromRootFiles(["package.json", "go.mod"])).toEqual([...GO, ...PNPM]);
  });

  it("GivenNeither_WhenDetected_ThenNothing", () => {
    expect(checksFromRootFiles(["Makefile", "README.md"])).toEqual([]);
  });
});

describe("detectionFresh", () => {
  const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
  const stored = (hoursAgo: number, readFailed = false) => ({
    repo: REPO.fullName,
    commands: readFailed ? [] : GO,
    readFailed,
    at: at(hoursAgo),
  });

  it("GivenADetectionUnderADayOld_WhenChecked_ThenItHolds", () => {
    expect(detectionFresh(stored(23), REPO.fullName, NOW)).toBe(true);
    expect(detectionFresh(stored(25), REPO.fullName, NOW)).toBe(false);
  });

  it("GivenAFailedRead_WhenChecked_ThenItHoldsAnHourOnly", () => {
    expect(detectionFresh(stored(0.5, true), REPO.fullName, NOW)).toBe(true);
    expect(detectionFresh(stored(2, true), REPO.fullName, NOW)).toBe(false);
  });

  it("GivenAnotherRepo_WhenChecked_ThenItDoesNotHold", () => {
    expect(detectionFresh(stored(1), "albernhagen/other", NOW)).toBe(false);
    expect(detectionFresh(null, REPO.fullName, NOW)).toBe(false);
  });
});

describe("detectChecks", () => {
  const project = {
    id: "tl",
    repos: [REPO.fullName],
    checkCommands: [] as string[],
    detectedChecks: null,
  };
  const quiet = () => {};

  it("GivenOwnChecks_WhenDetecting_ThenTheRepoIsNotRead", async () => {
    const host = new InMemoryCodeHost([REPO]);
    const read = vi.spyOn(host, "listFiles");
    expect(await detectChecks(host, { ...project, checkCommands: ["make"] }, NOW, quiet)).toBe(
      null,
    );
    expect(read).not.toHaveBeenCalled();
  });

  it("GivenTheRepoCantBeRead_WhenDetecting_ThenItRecordsAFailedReadAndLogsWhy", async () => {
    const host = new InMemoryCodeHost([REPO]);
    vi.spyOn(host, "listFiles").mockRejectedValue(new Error("rate limited"));
    const log = vi.fn();
    const detected = await detectChecks(host, project, NOW, log);
    expect(detected).toEqual({
      repo: REPO.fullName,
      commands: [],
      readFailed: true,
      at: NOW.toISOString(),
    });
    expect(log).toHaveBeenCalledWith(
      "WARNING",
      "agent checks not detected from the repo; the default checks run",
      expect.objectContaining({ reason: "Error: rate limited" }),
    );
    expect(checksRunOf({ checkCommands: [], detectedChecks: detected })).toEqual({
      commands: PNPM,
      source: "default",
    });
  });

  it("GivenAStaleGoDetection_WhenTheNextReadFails_ThenTheGoChecksAreKept", async () => {
    const host = new InMemoryCodeHost([REPO]);
    vi.spyOn(host, "listFiles").mockRejectedValue(new Error("rate limited"));
    const stale = {
      repo: REPO.fullName,
      commands: GO,
      readFailed: false,
      at: new Date(NOW.getTime() - 25 * 3_600_000).toISOString(),
    };
    const log = vi.fn();
    const detected = await detectChecks(host, { ...project, detectedChecks: stale }, NOW, log);
    expect(detected).toEqual({
      repo: REPO.fullName,
      commands: GO,
      readFailed: true,
      at: NOW.toISOString(),
    });
    expect(log).toHaveBeenCalledWith(
      "WARNING",
      "agent checks not read from the repo; the last detected checks run",
      expect.objectContaining({ reason: "Error: rate limited" }),
    );
    expect(checksRunOf({ checkCommands: [], detectedChecks: detected })).toEqual({
      commands: GO,
      source: "detected",
    });
  });

  it("GivenAnotherRepoDetection_WhenTheReadFails_ThenItsChecksAreNotKept", async () => {
    const host = new InMemoryCodeHost([REPO]);
    vi.spyOn(host, "listFiles").mockRejectedValue(new Error("rate limited"));
    const other = {
      repo: "albernhagen/other",
      commands: GO,
      readFailed: false,
      at: NOW.toISOString(),
    };
    const detected = await detectChecks(host, { ...project, detectedChecks: other }, NOW, quiet);
    expect(detected?.commands).toEqual([]);
  });
});

describe("RunService detected checks (AI-685)", () => {
  let tracker: InMemoryWorkTracker;
  let host: InMemoryCodeHost;
  let service: RunService;
  let projectId: string;

  const readyTicket = async () => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Log a run",
        body: "Andy logs a run.",
        acceptanceCriteria: ["WHEN Andy finishes a run THE SYSTEM SHALL log it"],
        size: "S",
        sizeReason: "one screen",
      },
      "andy",
    );
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    host = new InMemoryCodeHost([REPO]);
    service = new RunService(
      tracker,
      new InMemoryRunStore(() => NOW),
      new WorkflowExecutor(host),
      () => NOW,
      null,
      null,
      host,
    );
    projectId = (await tracker.createProject({ name: "Trail", key: "TL", repos: [REPO.fullName] }))
      .id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 3 });
  });

  it("GivenAGoRepoAndNoOwnChecks_WhenABuildStarts_ThenThePromptAndContextCarryGoChecksAndTheProjectStoresThem", async () => {
    host.files.set("go.mod", "module trail\n");
    const run = await service.start(projectId, (await readyTicket()).id, "build");

    expect(run.prompt).toContain("- `go vet ./...`\n- `go test ./...`\n- `go build ./...`");
    expect(run.prompt).not.toContain("pnpm run");
    const context = await service.context(run.id, run.executor!);
    expect(context.checks).toEqual(GO);
    expect((await tracker.getProject(projectId))?.detectedChecks).toEqual({
      repo: REPO.fullName,
      commands: GO,
      readFailed: false,
      at: NOW.toISOString(),
    });
  });

  it("GivenADetectionUnderADayOld_WhenAnotherBuildStarts_ThenTheRepoIsNotReadAgain", async () => {
    host.files.set("go.mod", "module trail\n");
    await service.start(projectId, (await readyTicket()).id, "build");
    const read = vi.spyOn(host, "listFiles");

    const run = await service.start(projectId, (await readyTicket()).id, "build");

    expect(read).not.toHaveBeenCalledWith(REPO.fullName, "", "main");
    expect(run.prompt).toContain("- `go vet ./...`");
  });

  it("GivenTheRepoCantBeRead_WhenABuildStarts_ThenItRunsTheDefaultChecksAndLogsWhy", async () => {
    vi.spyOn(host, "listFiles").mockRejectedValue(new Error("rate limited"));
    const run = await service.start(projectId, (await readyTicket()).id, "build");

    expect(run.status).toBe("queued");
    expect(run.prompt).toContain("- `pnpm run --if-present lint`");
    expect((await service.context(run.id, run.executor!)).checks).toEqual(PNPM);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("agent checks not detected from the repo; the default checks run"),
    );
  });

  it("GivenOwnChecks_WhenABuildStarts_ThenTheyRunAndNothingIsDetected", async () => {
    host.files.set("go.mod", "module trail\n");
    await tracker.updateProject(projectId, { checkCommands: ["make check"] });
    const run = await service.start(projectId, (await readyTicket()).id, "build");

    expect((await service.context(run.id, run.executor!)).checks).toEqual(["make check"]);
    expect((await tracker.getProject(projectId))?.detectedChecks).toBeNull();
  });

  it("GivenTheDetectionCantBeStored_WhenABuildStarts_ThenThePromptAndContextBothCarryTheStoredChecks", async () => {
    host.files.set("go.mod", "module trail\n");
    const ticket = await readyTicket();
    vi.spyOn(tracker, "updateProject").mockRejectedValueOnce(new Error("contention"));
    const run = await service.start(projectId, ticket.id, "build");

    expect(run.prompt).toContain("- `pnpm run --if-present lint`");
    expect(run.prompt).not.toContain("go vet");
    expect((await service.context(run.id, run.executor!)).checks).toEqual(PNPM);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("detected agent checks not stored; the stored checks run"),
    );
  });

  const TARGET = {
    buildRunId: "run-1",
    pullRequest: `${REPO.url}/pull/7`,
    number: 7,
    branch: "agent/TL-1/run-1",
    headSha: "a".repeat(40),
  };

  it("GivenAGoRepoAndNoOwnChecks_WhenASyncStarts_ThenThePromptAndContextCarryGoChecks", async () => {
    host.files.set("go.mod", "module trail\n");
    const run = await service.startSync(projectId, (await readyTicket()).id, TARGET);

    expect(run.prompt).toContain("- `go vet ./...`");
    expect(run.prompt).not.toContain("pnpm run");
    expect((await service.context(run.id, run.executor!)).checks).toEqual(GO);
  });

  it("GivenAGoRepoAndNoOwnChecks_WhenAFixStarts_ThenThePromptAndContextCarryGoChecks", async () => {
    host.files.set("go.mod", "module trail\n");
    const run = await service.startFix(projectId, (await readyTicket()).id, TARGET, [
      { name: "test", log: "FAIL" },
    ]);

    expect(run.prompt).toContain("- `go vet ./...`");
    expect(run.prompt).not.toContain("pnpm run");
    expect((await service.context(run.id, run.executor!)).checks).toEqual(GO);
  });
});
