import { readFileSync } from "node:fs";
import {
  InMemoryCodeHost,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  SETTINGS_RETRY_ATTEMPTS_MAX,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_FILES } from "../../../../platform/baseline/github.mjs";
import { BaselineSettingsService } from "./baseline-settings";
import { BASELINE_SOURCE } from "./registration";
import { NEEDS_YOU_TITLE, SettingsRollout } from "./settings-rollout";

const ROOT = new URL("../../../../", import.meta.url);
const SHA = "d".repeat(40);
const OLD = "c".repeat(40);
const WEB = "albernhagen/web";
const BRANCH = `baseline/update-${SHA.slice(0, 7)}`;
const NOW = new Date("2026-12-28T23:39:00.000Z");

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});
const record = (version: string) => JSON.stringify({ version, updated: "2026-12-28" });

describe("SettingsRollout retries the update PR's retired-check step (AI-1409)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let queue: InMemoryWatchdogQueue;
  const retry = () => ({ queue, limitedUntil: () => null, now: () => NOW });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB)]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    const read = host.readFile.bind(host);
    host.readFile = async (name: string, path: string, ...rest: unknown[]) => {
      const ref = rest[0];
      // The default branch records the older version; the open update PR's branch the new one.
      if (name === WEB && path === ".andy/baseline.json")
        return ref === BRANCH ? record(SHA) : record(OLD);
      const text = await read(name, path);
      if (ref !== OLD || !path.endsWith("ruleset-main.json") || text === null) return text;
      // The recorded (older) baseline still required the names a later one renamed.
      const old = JSON.parse(text) as {
        rules: { type: string; parameters?: { required_status_checks?: object[] } }[];
      };
      const rule = old.rules.find((r) => r.type === "required_status_checks")!;
      rule.parameters!.required_status_checks!.push(
        { context: "actionlint", integration_id: 15368 },
        { context: "codeql (actions)", integration_id: 15368 },
      );
      return JSON.stringify(old);
    };
    for (const sha of [OLD, SHA]) {
      host.commitRanges.set(`${sha}...main`, {
        status: "ahead",
        commits: { items: [], complete: true },
      });
    }
    tracker = new InMemoryWorkTracker();
    queue = new InMemoryWatchdogQueue();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
  });

  const liveRuleset = (checks: string[]) => {
    const key = WEB.toLowerCase();
    host.settings.set(`${key}#rulesets?includes_parents=false`, {
      status: 200,
      data: [{ id: 9, name: "protect-main" }],
    });
    host.settings.set(`${key}#rulesets/9`, {
      status: 200,
      data: {
        id: 9,
        name: "protect-main",
        rules: [
          { type: "deletion" },
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: checks.map((context) => ({ context, integration_id: 1 })),
            },
          },
        ],
      },
    });
  };

  const openUpdatePr = (branch = BRANCH) => {
    const number = 3000 + host.baselineProposals.length;
    host.baselineProposals.push({
      fullName: WEB,
      proposal: {} as never,
      opened: { number, url: `https://github.com/${WEB}/pull/${number}`, branch },
    });
    return number;
  };

  /** The project's queued try, as the watchdog runs it, with the queue's deadline. */
  const queuedTry = (attempt: number) =>
    new BaselineSettingsService(
      tracker,
      host,
      new SettingsRollout(host, tracker, undefined, null, retry()),
    ).retry("web", attempt);

  it("GivenTheStepTimesOut_WhenTheUpdatePrOpens_ThenAnotherTryIsQueuedAndNoTicket", async () => {
    // MEDI-258: "not done within 3 s" went to Andy; a slow answer is the queue's to retry.
    liveRuleset(["actionlint", "security-review"]);
    const rollout = new SettingsRollout(host, tracker, 0, null, retry());
    const result = await rollout.beforeUpdateMerge({ repo: WEB, sha: SHA, recorded: OLD });
    expect(result).toMatchObject({ repo: WEB, result: "timed_out", ticket: null });
    expect([...queue.queued.values()]).toEqual([
      { kind: "settings_retry", projectId: "web", attempt: 2, at: "2026-12-28T23:40:00.000Z" },
    ]);
    expect(await tracker.listTickets("web")).toEqual([]);
  });

  it("GivenGitHubsLimit_WhenTheUpdatePrOpens_ThenAnotherTryIsQueuedAndNoTicket", async () => {
    host.settings.set(`${WEB.toLowerCase()}#rulesets?includes_parents=false`, {
      status: 403,
      data: { message: "API rate limit exceeded for installation ID 1" },
    });
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    const result = await rollout.beforeUpdateMerge({ repo: WEB, sha: SHA, recorded: OLD });
    expect(result).toMatchObject({ repo: WEB, result: "failed", ticket: null, limited: true });
    expect([...queue.queued.values()]).toMatchObject([
      { kind: "settings_retry", projectId: "web", attempt: 2 },
    ]);
    expect(await tracker.listTickets("web")).toEqual([]);
  });

  it("GivenNoQueue_WhenTheStepTimesOut_ThenAndyGetsTheTicket", async () => {
    const rollout = new SettingsRollout(host, tracker, 0);
    await rollout.beforeUpdateMerge({ repo: WEB, sha: SHA, recorded: OLD });
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.title).toBe(NEEDS_YOU_TITLE);
  });

  it("GivenTheUpdatePrStillOpen_WhenTheQueuedTryRuns_ThenTheStepRunsForItsVersion", async () => {
    openUpdatePr();
    liveRuleset(["actionlint", "codeql (actions)", "security-review"]);
    await queuedTry(2);
    // The same write as when the PR opened: protect-main only, retired checks swapped.
    expect(host.settingWrites.map((w) => w.key)).toEqual([`PUT ${WEB.toLowerCase()}#rulesets/9`]);
    const body = JSON.stringify(host.settingWrites[0]!.body);
    expect(body).not.toContain("actionlint");
    expect(body).toContain('"check"');
  });

  it("GivenAFlaggedStep_WhenALaterQueuedTrySucceeds_ThenTheTicketCloses", async () => {
    openUpdatePr();
    liveRuleset(["actionlint", "codeql (actions)", "security-review"]);
    // An earlier step's last try timed out: the project's ticket names the repo.
    await new SettingsRollout(host, tracker, 0).retryUpdateOpened(
      WEB,
      "main",
      BRANCH,
      SETTINGS_RETRY_ATTEMPTS_MAX,
    );
    const [flagged] = await tracker.listTickets("web");
    expect(flagged?.needsAttention).toBe(true);
    // GitHub keeps what the try writes, so the read after it matches.
    const write = host.writeRepoSetting.bind(host);
    host.writeRepoSetting = async (name, method, subpath, body) => {
      const out = await write(name, method, subpath, body);
      const key = `${name.toLowerCase()}#${subpath}`;
      host.settings.set(key, { status: 200, data: { id: 9, ...(body as object) } });
      return out;
    };
    const results = await queuedTry(2);
    expect(host.settingWrites.map((w) => w.key)).toEqual([`PUT ${WEB.toLowerCase()}#rulesets/9`]);
    expect(results).toMatchObject([{ repo: WEB, result: "applied", closedTicket: flagged?.key }]);
    const [after] = await tracker.listTickets("web");
    expect(after?.stage).toBe("done");
    expect(after?.needsAttention).toBe(false);
  });

  it("GivenAnotherApplysRow_WhenAQueuedTryWritesNothing_ThenTheRowStays", async () => {
    // Apply settings timed out: its row names the repo, and a newer update PR is open.
    await new SettingsRollout(host, tracker, 0).applyRecorded(WEB, "main");
    const [flagged] = await tracker.listTickets("web");
    expect(flagged?.body).toContain(`apply ${WEB}`);
    openUpdatePr();
    // No retired check is live, so the update PR's step has nothing to write.
    liveRuleset(["security-review", "check"]);
    const results = await queuedTry(2);
    expect(host.settingWrites).toEqual([]);
    expect(results).toMatchObject([{ repo: WEB, result: "applied" }]);
    expect(results[0]).not.toHaveProperty("closedTicket");
    const [after] = await tracker.listTickets("web");
    expect(after?.needsAttention).toBe(true);
    expect(after?.body).toBe(flagged?.body);
  });

  it("GivenTheUpdatePrClosedOrMerged_WhenTheQueuedTryRuns_ThenTheStepDoesNotRun", async () => {
    host.closedProposals.add(openUpdatePr());
    liveRuleset(["actionlint", "codeql (actions)", "security-review"]);
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    const step = vi.spyOn(rollout, "retryUpdateOpened");
    // With no update PR open, the repo gets the project's usual recorded-version apply.
    const applied = vi.spyOn(rollout, "applyRecorded").mockResolvedValue(null);
    await new BaselineSettingsService(tracker, host, rollout).retry("web", 2);
    expect(step).not.toHaveBeenCalled();
    expect(applied).toHaveBeenCalledWith(WEB, "main", 2);
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenTheUpdatePrReplaced_WhenTheQueuedTryRuns_ThenNothingIsWrittenForTheOldOne", async () => {
    const NEWER = "e".repeat(40);
    host.closedProposals.add(openUpdatePr());
    openUpdatePr(`baseline/update-${NEWER.slice(0, 7)}`);
    // The newer PR's own step already swapped the retired checks when it opened.
    liveRuleset(["security-review", "check"]);
    await queuedTry(2);
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenTheBranchRecordNotOnTheSourceMain_WhenTheQueuedTryRuns_ThenNothingIsWritten", async () => {
    // The branch's record is the repo's text: only a commit on the source's main counts.
    host.commitRanges.delete(`${SHA}...main`);
    openUpdatePr();
    liveRuleset(["actionlint", "codeql (actions)", "security-review"]);
    await queuedTry(2);
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenTheLastTryTimesOut_WhenTheQueuedTryRuns_ThenAndyGetsTheTicketWithTheReason", async () => {
    openUpdatePr();
    liveRuleset(["actionlint", "security-review"]);
    const rollout = new SettingsRollout(host, tracker, 0, null, retry());
    const result = await rollout.retryUpdateOpened(
      WEB,
      "main",
      BRANCH,
      SETTINGS_RETRY_ATTEMPTS_MAX,
    );
    expect(queue.queued.size).toBe(0);
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.title).toBe(NEEDS_YOU_TITLE);
    expect(ticket?.body).toContain(`try ${SETTINGS_RETRY_ATTEMPTS_MAX}`);
    expect(result && "ticket" in result ? result.ticket : null).toBe(ticket?.key);
  });
});
