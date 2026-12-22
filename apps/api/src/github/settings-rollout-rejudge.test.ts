import { readFileSync } from "node:fs";
import { InMemoryCodeHost, InMemoryWatchdogQueue, InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_FILES } from "../../../../platform/baseline/github.mjs";
import { BaselineSettingsService } from "./baseline-settings";
import { BASELINE_SOURCE } from "./registration";
import { SettingsRollout } from "./settings-rollout";

const ROOT = new URL("../../../../", import.meta.url);
const SHA = "d".repeat(40);
const WEB = "albernhagen/web";
const MEDI = "albernhagen/medi";

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});

describe("SettingsRollout re-judges open PRs after an apply (AI-995)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let queue: InMemoryWatchdogQueue;
  const NOW = new Date("2026-12-22T10:00:20.000Z");
  const record = JSON.stringify({ version: SHA, updated: "2026-12-09" });
  const retry = () => ({ queue, limitedUntil: () => null, now: () => NOW });
  const triggered = () => [...queue.queued.values()].filter((c) => c.kind === "open_pr_project");

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB), repo(MEDI)]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    for (const r of [WEB, MEDI]) {
      host.repoFiles.set(r.toLowerCase(), new Map([[".andy/baseline.json", record]]));
    }
    host.commitRanges.set(`${SHA}...main`, {
      status: "ahead",
      commits: { items: [], complete: true },
    });
    tracker = new InMemoryWorkTracker();
    queue = new InMemoryWatchdogQueue();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB, MEDI] });
  });

  it("GivenApplySettings_WhenApplied_ThenTheProjectsOpenPrPassIsQueuedWithinTwoMinutes", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    vi.spyOn(rollout, "applyTo").mockResolvedValue([]);
    expect(await rollout.applyRecorded(WEB, "main")).toMatchObject({ result: "applied" });
    expect(triggered()).toEqual([
      { kind: "open_pr_project", projectId: "web", at: "2026-12-22T10:02:00.000Z" },
    ]);
  });

  it("GivenAnUpdatePrMerge_WhenItsSettingsApply_ThenTheProjectsOpenPrPassIsQueued", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    vi.spyOn(rollout, "applyTo").mockResolvedValue([]);
    const result = await rollout.afterUpdateMerge({
      repo: WEB,
      headRef: `baseline/update-${SHA.slice(0, 7)}`,
      mergeSha: "e".repeat(40),
    });
    expect(result).toMatchObject({ result: "applied" });
    expect(triggered().map((c) => c.projectId)).toEqual(["web"]);
  });

  it("GivenARolloutApplyingTwoReposOfOneProject_WhenDone_ThenOnePassIsQueued", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    vi.spyOn(rollout, "applyTo").mockResolvedValue([]);
    const results = await rollout.rollOut(SHA, "v1.4.0");
    expect(results.map((r) => r.result)).toEqual(["applied", "applied"]);
    expect(triggered()).toHaveLength(1);
  });

  it("GivenARetryApplyingTwoReposOfOneProject_WhenDone_ThenOnePassIsQueued", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    vi.spyOn(rollout, "applyTo").mockResolvedValue([]);
    const results = await new BaselineSettingsService(tracker, host, rollout).retry("web", 2);
    expect(results.map((r) => r.result)).toEqual(["applied", "applied"]);
    expect(triggered()).toHaveLength(1);
  });

  it("GivenAFailedOrRateLimitedApply_WhenDone_ThenNoPassIsQueued", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    const apply = vi.spyOn(rollout, "applyTo").mockRejectedValue(new Error("HTTP 500"));
    expect(await rollout.applyRecorded(WEB, "main")).toMatchObject({ result: "failed" });
    apply.mockRejectedValue(new Error("API rate limit exceeded"));
    expect(await rollout.applyRecorded(WEB, "main")).toMatchObject({ result: "failed" });
    expect(triggered()).toEqual([]);
  });

  it("GivenTheQueueRefusesThePass_WhenApplied_ThenTheOutcomeStaysApplied", async () => {
    const refusing = {
      ...retry(),
      queue: { scheduleCheck: () => Promise.reject(new Error("queue down")) },
    };
    const rollout = new SettingsRollout(host, tracker, undefined, null, refusing);
    vi.spyOn(rollout, "applyTo").mockResolvedValue([]);
    expect(await rollout.applyRecorded(WEB, "main")).toMatchObject({ result: "applied" });
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("open PR pass after a settings apply not queued"),
    );
  });
});
