import { readFileSync } from "node:fs";
import {
  BaselineConfig,
  InMemoryBaselineConfigStore,
  InMemoryCodeHost,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  SETTINGS_RETRY_ATTEMPTS_MAX,
} from "@andy/contracts";
import { systemReasonOf } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_FILES, type Gh } from "../../../../platform/baseline/github.mjs";
import { BaselineSettingsService } from "./baseline-settings";
import { BASELINE_SOURCE } from "./registration";
import {
  MAX_ROLLOUT_REPOS,
  LEGACY_NEEDS_YOU_TITLE,
  NEEDS_YOU_TITLE,
  SOURCE_NEEDS_YOU_TITLE,
  SettingsRollout,
  rolloutRepos,
  updateBranchSha,
  describeWrite,
} from "./settings-rollout";
import { liveRequiredChecks, withPinnedChecks } from "./settings-checks";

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

/** Every read refused (no administration grant) except the rulesets list, which is empty. */
function seedReads(host: InMemoryCodeHost, name: string) {
  const key = name.toLowerCase();
  const refused = { status: 403, data: { message: "Resource not accessible by integration" } };
  for (const sub of [
    "",
    "vulnerability-alerts",
    "automated-security-fixes",
    "private-vulnerability-reporting",
    "code-scanning/default-setup",
    "actions/permissions",
    "actions/permissions/workflow",
    "labels/security-accepted",
    "labels/review-accepted",
    "labels/no-auto-sync",
  ]) {
    host.settings.set(`${key}#${sub}`, refused);
  }
  host.settings.set(`${key}#rulesets?includes_parents=false`, { status: 200, data: [] });
}

describe("rolloutRepos", () => {
  it("GivenProjects_WhenListed_ThenEveryRepoOnceSortedAndTheSourceLeftOut", () => {
    const p = (repos: string[]) => ({ repos }) as never;
    expect(rolloutRepos([p([MEDI, BASELINE_SOURCE]), p([WEB, "Albernhagen/Medi"])])).toEqual([
      MEDI,
      WEB,
    ]);
  });
});

describe("SettingsRollout", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;

  beforeEach(async () => {
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB)]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    host.repoFiles.set(WEB.toLowerCase(), new Map());
    seedReads(host, WEB);
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "AI", key: "AI", repos: [BASELINE_SOURCE] });
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
  });

  it("GivenATicketUnderTheTitleBeforeAI689_WhenRolledOut_ThenItIsReusedNotDuplicated", async () => {
    // Adversarial review: a ticket opened before the rename is still the project's one ticket.
    const old = await tracker.createTicket(
      "web",
      {
        title: LEGACY_NEEDS_YOU_TITLE,
        type: "chore",
        body: "older failure",
        needsAttention: true,
        needsYouReason: systemReasonOf("todo", "Repo settings couldn't be applied.", new Date()),
      },
      "system",
    );
    const [result] = await new SettingsRollout(host, tracker).rollOut(SHA, "v1.4.0");
    const tickets = await tracker.listTickets("web");
    expect(tickets.map((t) => t.title)).toEqual([LEGACY_NEEDS_YOU_TITLE]);
    expect(result && "ticket" in result ? result.ticket : null).toBe(old.key);
  });

  it("GivenNoAdminGrant_WhenRolledOut_ThenOnlyTheMissingRulesetsAreWrittenAndNeedsYouSaysWhy", async () => {
    const [result, ...rest] = await new SettingsRollout(host, tracker).rollOut(SHA, "v1.4.0");
    expect(rest).toEqual([]);
    expect(result).toMatchObject({ repo: WEB, result: "incomplete" });
    // The source repo is never touched; the three rulesets are created on the managed repo.
    expect(host.settingWrites.map((w) => w.key)).toEqual([
      `POST ${WEB}#rulesets`,
      `POST ${WEB}#rulesets`,
      `POST ${WEB}#rulesets`,
    ]);
    const names = host.settingWrites.map((w) => (w.body as { name: string }).name);
    expect(names).toEqual(["protect-main", "protect-release-tags", "create-release-tags"]);
    const tickets = await tracker.listTickets("web");
    expect(tickets.map((t) => t.title)).toEqual([NEEDS_YOU_TITLE]);
    expect(result && "ticket" in result ? result.ticket : null).toBe(tickets[0]?.key);
    expect(tickets[0]?.body).toContain("v1.4.0");
    expect(tickets[0]?.needsAttention).toBe(true);
    expect(tickets[0]?.body).toContain(`apply ${WEB}`);
  });

  it("GivenAProjectWithAnOffWorkflowAndAnOffRule_WhenRolledOut_ThenItsCheckAndRuleAreLeftOut", async () => {
    // AI-585: the project's platform files configuration shapes its rulesets.
    host.repoFiles
      .get(BASELINE_SOURCE.toLowerCase())!
      .set(
        "platform/baseline/manifest.json",
        readFileSync(new URL("platform/baseline/manifest.json", ROOT), "utf8"),
      );
    const configs = new InMemoryBaselineConfigStore();
    const meta = { updatedAt: "2026-12-06T00:00:00.000Z", updatedBy: "user:andy" };
    await configs.put(
      BaselineConfig.parse({
        projectId: "web",
        items: {
          ".github/workflows/e2e.yml": {
            state: "off",
            reason: "No UI",
            keptAtVersion: null,
            ...meta,
          },
        },
        rules: {
          "protect-release-tags/update": {
            state: "off",
            reason: "Tags move",
            keptAtVersion: null,
            ...meta,
          },
        },
        updatedAt: meta.updatedAt,
      }),
      null,
    );
    await new SettingsRollout(host, tracker, undefined, configs).rollOut(SHA, "v1.4.0");
    const [main, tags] = host.settingWrites.map(
      (w) => w.body as { rules: { type: string; parameters?: Record<string, unknown> }[] },
    );
    const checks = (
      main!.rules.find((r) => r.type === "required_status_checks")!.parameters!
        .required_status_checks as { context: string }[]
    ).map((c) => c.context);
    expect(checks).not.toContain("e2e");
    expect(checks).toContain("check");
    expect(tags!.rules.map((r) => r.type)).not.toContain("update");
  });

  it("GivenTheConfigUnreadable_WhenRolledOut_ThenTheRepoFailsAndNothingIsWritten", async () => {
    const configs = { get: () => Promise.reject(new Error("firestore down")) };
    const [result] = await new SettingsRollout(host, tracker, undefined, configs).rollOut(
      SHA,
      "v1.4.0",
    );
    expect(result).toMatchObject({ repo: WEB, result: "failed" });
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenAnOpenNeedsYouTicket_WhenRedeliveredOrReleasedAgain_ThenNoSecondTicket", async () => {
    // Adversarial review: a redelivery or the next release must not pile tickets up.
    const rollout = new SettingsRollout(host, tracker);
    const [first] = await rollout.rollOut(SHA, "v1.4.0");
    const [again] = await rollout.rollOut(SHA, "v1.4.0");
    const [next] = await rollout.rollOut(SHA, "v1.5.0");
    const tickets = await tracker.listTickets("web");
    expect(tickets).toHaveLength(1);
    expect([first, again, next].map((r) => (r && "ticket" in r ? r.ticket : null))).toEqual([
      tickets[0]!.key,
      tickets[0]!.key,
      tickets[0]!.key,
    ]);
    // Once Andy closes it, a later failure asks again.
    await tracker.updateTicket(
      "web",
      tickets[0]!.id,
      { stage: { to: "cancelled", forced: true, reason: null } },
      "andy",
    );
    await rollout.rollOut(SHA, "v1.6.0");
    expect(await tracker.listTickets("web")).toHaveLength(2);
  });

  it("GivenAnOpenTicket_WhenAnotherRepoFailsLater_ThenItIsAddedToThatTicketOnce", async () => {
    // Adversarial review: a ticket key is reported only for a repo the ticket names.
    const rollout = new SettingsRollout(host, tracker);
    await rollout.rollOut(SHA, "v1.4.0");
    const web2 = "albernhagen/web2";
    seedReads(host, web2);
    const grown = Object.assign(Object.create(tracker) as InMemoryWorkTracker, {
      listProjects: async () =>
        (await tracker.listProjects()).map((p) =>
          p.id === "web" ? { ...p, repos: [WEB, web2] } : p,
        ),
    });
    await new SettingsRollout(host, grown).rollOut(SHA, "v1.5.0");
    await new SettingsRollout(host, grown).rollOut(SHA, "v1.5.0");
    const tickets = await tracker.listTickets("web");
    expect(tickets).toHaveLength(1);
    const body = tickets[0]!.body;
    expect(body.split(`apply ${web2}\n`)).toHaveLength(2);
    expect(body.split(`apply ${WEB}\n`)).toHaveLength(2);
    expect(body).toContain("v1.5.0");
  });

  it("GivenEverySectionOk_WhenRolledOut_ThenAppliedAndNoTicket", async () => {
    class Ok extends SettingsRollout {
      override applyTo = async () => [{ section: "repo", status: "ok" as const, diffs: [] }];
    }
    expect(await new Ok(host, tracker).rollOut(SHA, "v1.4.0")).toEqual([
      {
        repo: WEB,
        result: "applied",
        sections: [{ section: "repo", status: "ok", diffs: [] }],
        changed: [],
      },
    ]);
    expect(await tracker.listTickets("web")).toEqual([]);
  });

  it("GivenASectionStillDrifts_WhenRolledOut_ThenIncompleteAndNeedsYouNamesIt", async () => {
    class Drift extends SettingsRollout {
      override applyTo = async () => [
        { section: "repo", status: "ok" as const, diffs: [] },
        { section: "labels", status: "drift" as const, diffs: [] },
        { section: "actions", status: "unreadable" as const, diffs: [], error: "HTTP 403" },
      ];
    }
    const [result] = await new Drift(host, tracker).rollOut(SHA, "v1.4.0");
    expect(result).toMatchObject({
      repo: WEB,
      result: "incomplete",
      error: "labels: drift; actions: unreadable (HTTP 403)",
    });
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.body).toContain(`- ${WEB}: labels: drift; actions: unreadable (HTTP 403)`);
  });

  it("GivenAWriteRefused_WhenRolledOut_ThenFailedWithTheReason", async () => {
    host.writeAnswers.set(`${WEB}#rulesets`, { status: 422, data: { message: "Invalid rule" } });
    const [result] = await new SettingsRollout(host, tracker).rollOut(SHA, "v1.4.0");
    expect(result).toMatchObject({ repo: WEB, result: "failed" });
    expect(result && "error" in result ? result.error : "").toMatch(/422/);
  });

  it("GivenASlowRepo_WhenRolledOut_ThenTimedOutAtTheDeadline", async () => {
    const slow = Object.assign(Object.create(host) as InMemoryCodeHost, {
      readRepoSetting: () => new Promise<never>(() => {}),
    });
    const [result] = await new SettingsRollout(slow, tracker, 5).rollOut(SHA, "v1.4.0");
    expect(result).toMatchObject({ repo: WEB, result: "timed_out" });
  });

  it("GivenMoreReposThanTheCap_WhenRolledOut_ThenTheRestGetNeedsYou", async () => {
    const many = Array.from({ length: MAX_ROLLOUT_REPOS + 1 }, (_, i) => `albernhagen/r${i + 10}`);
    for (const r of many) {
      seedReads(host, r);
    }
    await tracker.createProject({ name: "Many", key: "MANY", repos: many });
    const results = await new SettingsRollout(host, tracker).rollOut(SHA, "v1.4.0");
    expect(results.filter((r) => r.result === "over_cap").map((r) => r.repo)).toEqual([
      many[MAX_ROLLOUT_REPOS],
      WEB,
    ]);
    // One ticket per project, naming each of its unfinished repos (not one per repo).
    const tickets = await tracker.listTickets("many");
    expect(tickets).toHaveLength(1);
    for (const r of many) expect(tickets[0]!.body).toContain(`apply ${r}`);
  });

  it("GivenTheSourceRepo_WhenAppliedDirectly_ThenRefused", async () => {
    // Defense in depth (security review): not only the repo list keeps the source out.
    const rollout = new SettingsRollout(host, tracker);
    await expect(rollout.applyTo(BASELINE_SOURCE, {})).rejects.toThrow(/never writes/);
  });

  it("GivenTheDeadlinePassed_WhenAWriteIsDue_ThenItIsSkipped", async () => {
    const rollout = new SettingsRollout(host, tracker);
    const cfg = (await import("../../../../platform/baseline/github.mjs")).parseConfig((f) =>
      readFileSync(new URL(`platform/baseline/github/${f}`, ROOT), "utf8"),
    );
    await expect(rollout.applyTo(WEB, cfg, { expired: true })).rejects.toThrow(/deadline/);
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenTheConfigMissingAtTheSha_WhenRolledOut_ThenNothingRuns", async () => {
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), new Map());
    expect(await new SettingsRollout(host, tracker).rollOut(SHA, "v1.4.0")).toEqual([]);
    expect(host.settingWrites).toEqual([]);
  });
});

describe("updateBranchSha", () => {
  it("GivenBranches_WhenRead_ThenOnlyAnUpdateBranchNamesASha", () => {
    expect(updateBranchSha("baseline/update-abc1234")).toBe("abc1234");
    expect(updateBranchSha("baseline/update-abc1234-0f1e2d3c")).toBe("abc1234"); // AI-585
    expect(updateBranchSha("baseline/update-ABC1234")).toBeNull();
    expect(updateBranchSha("baseline/update-abc1234x")).toBeNull();
    expect(updateBranchSha("m1.2/feature")).toBeNull();
  });
});

describe("SettingsRollout after a merge (AI-577)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  const MERGE = "e".repeat(40);
  const record = (version: string) => JSON.stringify({ version, updated: "2026-12-06" });

  beforeEach(async () => {
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB)]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    host.repoFiles.set(WEB.toLowerCase(), new Map([[".andy/baseline.json", record(SHA)]]));
    seedReads(host, WEB);
    host.commitRanges.set(`${SHA}...main`, {
      status: "ahead",
      commits: { items: [], complete: true },
    });
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "AI", key: "AI", repos: [BASELINE_SOURCE] });
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
  });

  const merged = (headRef: string, repoName = WEB) => ({
    repo: repoName,
    number: 7,
    headRef,
    mergeSha: MERGE,
  });

  it("GivenABaselineUpdatePrMerged_WhenFollowedUp_ThenThatRepoGetsTheRulesets", async () => {
    const result = await new SettingsRollout(host, tracker).afterUpdateMerge(
      merged(`baseline/update-${SHA.slice(0, 7)}`),
    );
    expect(result).toMatchObject({ repo: WEB, result: "incomplete" });
    const names = host.settingWrites.map((w) => (w.body as { name: string }).name);
    expect(names).toEqual(["protect-main", "protect-release-tags", "create-release-tags"]);
    // Only managed checks: the source-only ones (e.g. sandbox-self-test) never reach a managed repo.
    const main = host.settingWrites[0]!.body as { rules: { type: string; parameters?: never }[] };
    const checks = JSON.stringify(main.rules);
    expect(checks).toContain('"check"');
    expect(checks).not.toContain("sandbox-self-test");
    // The 403s land on the project's one Needs-you ticket, with the fix linked.
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.title).toBe(NEEDS_YOU_TITLE);
    expect(ticket?.body).toContain("https://github.com/settings/installations");
  });

  it("GivenAProjectWithItsOwnRequiredChecks_WhenAnUpdateMergeIsFollowedUp_ThenTheRulesetRequiresThemWithThePlatformChecks", async () => {
    // AI-795: the apply after an update merge requires the project's ci-project.yml jobs too.
    host.repoFiles
      .get(BASELINE_SOURCE.toLowerCase())!
      .set(
        "platform/baseline/manifest.json",
        readFileSync(new URL("platform/baseline/manifest.json", ROOT), "utf8"),
      );
    const configs = new InMemoryBaselineConfigStore();
    await configs.put(
      BaselineConfig.parse({
        projectId: "web",
        requiredChecks: ["check-go"],
        updatedAt: "2026-12-22T00:00:00.000Z",
      }),
      null,
    );
    await new SettingsRollout(host, tracker, undefined, configs).afterUpdateMerge(
      merged(`baseline/update-${SHA.slice(0, 7)}`),
    );
    const main = host.settingWrites[0]!.body as {
      name: string;
      rules: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[];
    };
    expect(main.name).toBe("protect-main");
    const checks = main.rules
      .find((r) => r.type === "required_status_checks")!
      .parameters!.required_status_checks!.map((c) => c.context);
    expect(checks).toContain("check");
    expect(checks).toContain("check-go");
  });

  it("GivenAnyOtherBranchMerged_WhenFollowedUp_ThenNothingIsReadOrWritten", async () => {
    const rollout = new SettingsRollout(host, tracker);
    expect(await rollout.afterUpdateMerge(merged("m1.2/feature"))).toBeNull();
    expect(host.settingWrites).toEqual([]);
    expect(await tracker.listTickets("web")).toEqual([]);
  });

  it("GivenTheSourceRepo_WhenAnUpdateBranchMerges_ThenTheAppNeverWritesIt", async () => {
    const rollout = new SettingsRollout(host, tracker);
    const pr = merged(`baseline/update-${SHA.slice(0, 7)}`, BASELINE_SOURCE);
    expect(await rollout.afterUpdateMerge(pr)).toBeNull();
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenARecordNamingAnotherBaseline_WhenFollowedUp_ThenNothingIsWrittenAndNeedsYouSaysWhy", async () => {
    host.repoFiles.get(WEB.toLowerCase())!.set(".andy/baseline.json", record("f".repeat(40)));
    const result = await new SettingsRollout(host, tracker).afterUpdateMerge(
      merged(`baseline/update-${SHA.slice(0, 7)}`),
    );
    expect(result).toMatchObject({ repo: WEB, result: "failed" });
    expect(result && "error" in result ? result.error : "").toMatch(
      /doesn't name platform files version/,
    );
    expect(host.settingWrites).toEqual([]);
    expect((await tracker.listTickets("web")).map((t) => t.title)).toEqual([NEEDS_YOU_TITLE]);
  });

  it("GivenARecordNamingACommitOffTheSourcesMain_WhenFollowedUp_ThenNothingIsWritten", async () => {
    // A fork PR's commit is readable through the source repo: it must not choose the rules.
    host.commitRanges.set(`${SHA}...main`, {
      status: "diverged",
      commits: { items: [], complete: true },
    });
    const result = await new SettingsRollout(host, tracker).afterUpdateMerge(
      merged(`baseline/update-${SHA.slice(0, 7)}`),
    );
    expect(result).toMatchObject({ repo: WEB, result: "failed" });
    expect(result && "error" in result ? result.error : "").toMatch(/not a commit on/);
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenAHangingRepo_WhenAnUpdateMergeIsFollowedUp_ThenTimedOutWithOneNeedsYouTicket", async () => {
    // Adversarial review: the webhook's merge follow-up must end at its deadline, not GitHub's.
    const slow = Object.assign(Object.create(host) as InMemoryCodeHost, {
      readRepoSetting: () => new Promise<never>(() => {}),
    });
    const result = await new SettingsRollout(slow, tracker, 5).afterUpdateMerge(
      merged(`baseline/update-${SHA.slice(0, 7)}`),
    );
    expect(result).toMatchObject({ repo: WEB, result: "timed_out" });
    const tickets = await tracker.listTickets("web");
    expect(tickets.map((t) => t.title)).toEqual([NEEDS_YOU_TITLE]);
    expect(tickets[0]!.body).toContain(`apply ${WEB}`);
  });

  it("GivenNoDeliveryBudgetLeft_WhenAnUpdateMergeIsFollowedUp_ThenNothingIsWrittenAndNeedsYouSaysSo", async () => {
    // Adversarial review: slow earlier webhook steps leave 0 ms; the repo goes on Needs-you.
    const result = await new SettingsRollout(host, tracker, 0).afterUpdateMerge(
      merged(`baseline/update-${SHA.slice(0, 7)}`),
    );
    expect(result).toMatchObject({ repo: WEB, result: "timed_out" });
    expect(host.settingWrites).toEqual([]);
    expect((await tracker.listTickets("web")).map((t) => t.title)).toEqual([NEEDS_YOU_TITLE]);
  });

  const sourcePr = (paths: string[]) =>
    host.pullRequests.set(7, {
      files: { items: paths.map((path) => ({ path, previousPath: null })), complete: true },
    } as never);

  it("GivenASourcePrChangedTheRuleset_WhenMerged_ThenAndyGetsOneNeedsYouTicketWithCommands", async () => {
    sourcePr(["platform/baseline/github/ruleset-main.json", "README.md"]);
    const rollout = new SettingsRollout(host, tracker);
    const key = await rollout.afterSourceMerge({ number: 7, mergeSha: MERGE });
    const tickets = await tracker.listTickets("ai");
    expect(tickets.map((t) => t.title)).toEqual([SOURCE_NEEDS_YOU_TITLE]);
    expect(key).toBe(tickets[0]!.key);
    expect(tickets[0]!.needsAttention).toBe(true);
    expect(tickets[0]!.body).toContain(`#${MERGE} apply ${BASELINE_SOURCE}`);
    expect(tickets[0]!.body).toContain(`https://github.com/${BASELINE_SOURCE}/settings/rules`);
    // AI-945: the Checks grant comes first, or the required task-evals check blocks every PR.
    expect(tickets[0]!.body.startsWith("**First:**")).toBe(true);
    expect(tickets[0]!.body).toContain("Checks: Read and write");
    expect(tickets[0]!.body).toContain(
      `https://github.com/${BASELINE_SOURCE}/blob/${MERGE}/platform/baseline/github/ruleset-main.json`,
    );
    // The App still writes nothing on the source.
    expect(host.settingWrites).toEqual([]);
    // A second ruleset merge updates the same ticket with the newer commit.
    const next = "a".repeat(40);
    await rollout.afterSourceMerge({ number: 7, mergeSha: next });
    const again = await tracker.listTickets("ai");
    expect(again).toHaveLength(1);
    expect(again[0]!.body).toContain(`#${next} apply`);
  });

  it("GivenNoDeliveryBudgetLeft_WhenASourceRulesetMergeIsFollowedUp_ThenNothingReadAndARedeliveryAsks", async () => {
    sourcePr(["platform/baseline/github/ruleset-main.json"]);
    const rollout = new SettingsRollout(host, tracker);
    expect(await rollout.afterSourceMerge({ number: 7, mergeSha: MERGE, budgetMs: 0 })).toBeNull();
    expect(await tracker.listTickets("ai")).toEqual([]);
    // The redelivery, with time left, asks Andy.
    expect(
      await rollout.afterSourceMerge({ number: 7, mergeSha: MERGE, budgetMs: 5_000 }),
    ).not.toBeNull();
  });

  it("GivenAHangingChangedFilesRead_WhenASourceMergeIsFollowedUp_ThenItStopsAtTheBudget", async () => {
    const slow = Object.assign(Object.create(host) as InMemoryCodeHost, {
      listChangedFiles: () => new Promise<never>(() => {}),
    });
    expect(
      await new SettingsRollout(slow, tracker).afterSourceMerge({
        number: 7,
        mergeSha: MERGE,
        budgetMs: 5,
      }),
    ).toBeNull();
    expect(await tracker.listTickets("ai")).toEqual([]);
  });

  it("GivenTheQueuedCheckRunsTwice_WhenARulesetChanged_ThenOneOpenTicketStays", async () => {
    sourcePr(["platform/baseline/github/ruleset-main.json"]);
    const rollout = new SettingsRollout(host, tracker);
    const first = await rollout.finishSourceMerge({ number: 7, mergeSha: MERGE });
    const second = await rollout.finishSourceMerge({ number: 7, mergeSha: MERGE });
    expect(second).toBe(first);
    expect(await tracker.listTickets("ai")).toHaveLength(1);
  });

  it("GivenTheChangedFilesReadFails_WhenTheQueuedCheckRuns_ThenItThrowsSoTheQueueRetries", async () => {
    const failing = Object.assign(Object.create(host) as InMemoryCodeHost, {
      listChangedFiles: () => Promise.reject(new Error("HTTP 502")),
    });
    await expect(
      new SettingsRollout(failing, tracker).finishSourceMerge({ number: 7, mergeSha: MERGE }),
    ).rejects.toThrow("HTTP 502");
    expect(await tracker.listTickets("ai")).toEqual([]);
  });

  it("GivenASourcePrWithoutRulesetChanges_WhenMerged_ThenNoTicket", async () => {
    sourcePr(["platform/baseline/github/labels.json", "README.md"]);
    expect(
      await new SettingsRollout(host, tracker).afterSourceMerge({ number: 7, mergeSha: MERGE }),
    ).toBeNull();
    expect(await tracker.listTickets("ai")).toEqual([]);
  });
});

describe("withPinnedChecks (AI-577)", () => {
  const cfg = (checks: string[], extra: object = {}) =>
    ({
      ...extra,
      ruleset: {
        name: "protect-main",
        rules: [
          { type: "deletion" },
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: checks.map((context) => ({ context, integration_id: 1 })),
            },
          },
        ],
      },
    }) as never;
  const checksOf = (c: unknown) =>
    (
      c as {
        ruleset: { rules: { parameters?: { required_status_checks?: { context: string }[] } }[] };
      }
    ).ruleset.rules
      .flatMap((r) => r.parameters?.required_status_checks ?? [])
      .map((x) => x.context);

  it("GivenANewerMainWithChecksTheRepoLacks_WhenPinned_ThenOnlyChecksBothRequireAreKept", () => {
    const tip = cfg(["check", "scans", "e2e"], { labels: ["tip"] });
    const pinned = cfg(["check", "e2e", "old-check"], { labels: ["old"] });
    const out = withPinnedChecks(tip, pinned) as unknown as { labels: string[] };
    expect(checksOf(out)).toEqual(["check", "e2e"]);
    // Everything else comes from main: an older baseline never brings back its own settings.
    expect(out.labels).toEqual(["tip"]);
  });

  it("GivenTheSameChecks_WhenPinned_ThenMainsConfigUnchanged", () => {
    const tip = cfg(["check"]);
    expect(withPinnedChecks(tip, cfg(["check", "extra"]))).toBe(tip);
  });
});

describe("SettingsRollout when an update PR opens (AI-694)", () => {
  const OLD = "c".repeat(40);
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;

  beforeEach(async () => {
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB)]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    // The recorded (older) baseline still required the names a later one renamed.
    const read = host.readFile.bind(host);
    // The fake ignores refs; the rollout passes one as its third argument.
    host.readFile = async (name: string, path: string, ...rest: unknown[]) => {
      const ref = rest[0];
      const text = await read(name, path);
      if (ref !== OLD || !path.endsWith("ruleset-main.json") || text === null) return text;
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
    host.commitRanges.set(`${OLD}...main`, {
      status: "ahead",
      commits: { items: [], complete: true },
    });
    tracker = new InMemoryWorkTracker();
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

  it("GivenRetiredCheckNamesStillRequired_WhenTheUpdatePrOpens_ThenTheNewRulesetIsWrittenNow", async () => {
    liveRuleset(["actionlint", "codeql (actions)", "security-review"]);
    const result = await new SettingsRollout(host, tracker).beforeUpdateMerge({
      repo: WEB,
      sha: SHA,
      recorded: OLD,
    });
    expect(result?.repo).toBe(WEB);
    // Only the ruleset section: one PUT of protect-main, as the merge would write it.
    expect(host.settingWrites.map((w) => w.key)).toEqual([`PUT ${WEB.toLowerCase()}#rulesets/9`]);
    const body = host.settingWrites[0]!.body as {
      name: string;
      rules: { type: string; parameters?: { required_status_checks: { context: string }[] } }[];
    };
    expect(body.name).toBe("protect-main");
    const checks = body.rules
      .find((r) => r.type === "required_status_checks")!
      .parameters!.required_status_checks.map((c) => c.context);
    // Fails closed: retired names go, their successors are required at once; never none.
    expect(checks).not.toContain("actionlint");
    expect(checks).toContain("check");
    expect(checks).toContain("scans");
    expect(checks).not.toContain("sandbox-self-test");
  });

  it("GivenAProjectCheckAndARetiredCheck_WhenTheUpdatePrOpens_ThenTheWriteKeepsTheProjectCheck", async () => {
    // AI-795: a project's own check is never "retired" (the recorded platform files didn't have it).
    host.repoFiles
      .get(BASELINE_SOURCE.toLowerCase())!
      .set(
        "platform/baseline/manifest.json",
        readFileSync(new URL("platform/baseline/manifest.json", ROOT), "utf8"),
      );
    const configs = new InMemoryBaselineConfigStore();
    await configs.put(
      BaselineConfig.parse({
        projectId: "web",
        requiredChecks: ["check-go"],
        updatedAt: "2026-12-22T00:00:00.000Z",
      }),
      null,
    );
    liveRuleset(["actionlint", "check-go", "security-review"]);
    await new SettingsRollout(host, tracker, undefined, configs).beforeUpdateMerge({
      repo: WEB,
      sha: SHA,
      recorded: OLD,
    });
    const body = host.settingWrites[0]!.body as {
      rules: { type: string; parameters?: { required_status_checks: { context: string }[] } }[];
    };
    const checks = body.rules
      .find((r) => r.type === "required_status_checks")!
      .parameters!.required_status_checks.map((c) => c.context);
    expect(checks).not.toContain("actionlint");
    expect(checks).toContain("check-go");
    expect(checks).toContain("check");
  });

  it("GivenOnlyCurrentChecks_WhenTheUpdatePrOpens_ThenNothingIsWritten", async () => {
    // Fewer than the platform files requires is not stale: the merge adds the rest.
    liveRuleset(["security-review", "check"]);
    await new SettingsRollout(host, tracker).beforeUpdateMerge({
      repo: WEB,
      sha: SHA,
      recorded: OLD,
    });
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenOnlyACheckTheRepoAddedItself_WhenTheUpdatePrOpens_ThenNothingIsWritten", async () => {
    liveRuleset(["security-review", "my-own-check"]);
    await new SettingsRollout(host, tracker).beforeUpdateMerge({
      repo: WEB,
      sha: SHA,
      recorded: OLD,
    });
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenARecordedVersionNotOnTheSourceMain_WhenTheUpdatePrOpens_ThenNothingIsWritten", async () => {
    liveRuleset(["actionlint"]);
    host.commitRanges.set(`${OLD}...main`, {
      status: "diverged",
      commits: { items: [], complete: true },
    });
    await new SettingsRollout(host, tracker).beforeUpdateMerge({
      repo: WEB,
      sha: SHA,
      recorded: OLD,
    });
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenNoRecordedVersion_WhenTheUpdatePrOpens_ThenNothingRuns", async () => {
    liveRuleset(["actionlint"]);
    const rollout = new SettingsRollout(host, tracker);
    expect(await rollout.beforeUpdateMerge({ repo: WEB, sha: SHA, recorded: null })).toBeNull();
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenTheSourceOrAnUnmanagedRepo_WhenAnUpdatePrOpens_ThenNothingRuns", async () => {
    const rollout = new SettingsRollout(host, tracker);
    expect(
      await rollout.beforeUpdateMerge({ repo: BASELINE_SOURCE, sha: SHA, recorded: OLD }),
    ).toBeNull();
    expect(await rollout.beforeUpdateMerge({ repo: MEDI, sha: SHA, recorded: OLD })).toBeNull();
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenTheRulesetUnreadable_WhenTheUpdatePrOpens_ThenTheProjectGetsANeedsYouTicket", async () => {
    host.settings.set(`${WEB.toLowerCase()}#rulesets?includes_parents=false`, {
      status: 403,
      data: { message: "Resource not accessible by integration" },
    });
    const result = await new SettingsRollout(host, tracker).beforeUpdateMerge({
      repo: WEB,
      sha: SHA,
      recorded: OLD,
    });
    expect(result).toMatchObject({ repo: WEB, result: "failed" });
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.title).toBe(NEEDS_YOU_TITLE);
  });
});

describe("SettingsRollout Apply settings (AI-694)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  const record = (version: string) => JSON.stringify({ version, updated: "2026-12-09" });

  beforeEach(async () => {
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB)]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    host.repoFiles.set(WEB.toLowerCase(), new Map([[".andy/baseline.json", record(SHA)]]));
    host.commitRanges.set(`${SHA}...main`, {
      status: "ahead",
      commits: { items: [], complete: true },
    });
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
  });

  it("GivenAnApplyThatTimedOut_WhenAppliedAgain_ThenItsTicketCloses", async () => {
    // The merge's apply ran out of time: the project's ticket names the repo.
    await new SettingsRollout(host, tracker, 0).applyRecorded(WEB, "main");
    const [flagged] = await tracker.listTickets("web");
    expect(flagged?.title).toBe(NEEDS_YOU_TITLE);
    expect(flagged?.body).toContain("/p/web/settings#baseline");
    const rollout = new SettingsRollout(host, tracker);
    const apply = vi
      .spyOn(rollout, "applyTo")
      .mockResolvedValue([{ section: "ruleset", status: "ok", diffs: [] }]);
    const result = await rollout.applyRecorded(WEB, "main");
    expect(result).toMatchObject({ repo: WEB, result: "applied", closedTicket: flagged?.key });
    expect(apply).toHaveBeenCalledOnce();
    const [after] = await tracker.listTickets("web");
    expect(after?.stage).toBe("done");
    expect(after?.needsAttention).toBe(false);
  });

  it("GivenATicketNamingTwoRepos_WhenOneApplies_ThenOnlyItLeavesTheTicket", async () => {
    host.repoFiles.set(MEDI.toLowerCase(), new Map([[".andy/baseline.json", record(SHA)]]));
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB, MEDI] });
    const slow = new SettingsRollout(host, tracker, 0);
    await slow.applyRecorded(WEB, "main");
    await slow.applyRecorded(MEDI, "main");
    const rollout = new SettingsRollout(host, tracker);
    vi.spyOn(rollout, "applyTo").mockResolvedValue([]);
    await rollout.applyRecorded(WEB, "main");
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.stage).not.toBe("done");
    expect(ticket?.body).toContain(`apply ${MEDI}`);
    expect(ticket?.body).not.toContain(`apply ${WEB}`);
  });

  it("GivenSettingsWritten_WhenApplied_ThenWhatChangedIsNamedOnce_AndTheRequiredChecksRead", async () => {
    const live = {
      rules: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "test" }, { context: "lint" }] },
        },
      ],
    };
    class Writes extends SettingsRollout {
      override applyTo: SettingsRollout["applyTo"] = async (repoName, _base, stop) => {
        const gh = (this as unknown as { ghFor: (r: string, s: unknown) => Gh }).ghFor(
          repoName,
          stop,
        );
        await gh("PUT", `repos/${repoName}/rulesets/1`, { name: "protect-main", rules: [] });
        await gh("PUT", `repos/${repoName}/rulesets/1`, { name: "protect-main", rules: [] });
        await gh("POST", `repos/${repoName}/labels`, { name: "agent", color: "000000" });
        return [{ section: "ruleset", status: "ok", diffs: [], live }];
      };
    }
    const result = await new Writes(host, tracker).applyRecorded(WEB, "main");
    expect(result).toMatchObject({
      result: "applied",
      changed: ['Ruleset "protect-main"', 'Label "agent"'],
    });
    expect(result?.result === "applied" && liveRequiredChecks(result.sections)).toEqual([
      "lint",
      "test",
    ]);
  });

  it("GivenARecordNotOnTheSourceMain_WhenApplied_ThenNothingIsWritten", async () => {
    host.commitRanges.set(`${SHA}...main`, {
      status: "diverged",
      commits: { items: [], complete: true },
    });
    const result = await new SettingsRollout(host, tracker).applyRecorded(WEB, "main");
    expect(result).toMatchObject({ result: "failed" });
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenTheSourceOrAnUnmanagedRepo_WhenApplied_ThenNull", async () => {
    const rollout = new SettingsRollout(host, tracker);
    expect(await rollout.applyRecorded(BASELINE_SOURCE, "main")).toBeNull();
    expect(await rollout.applyRecorded(MEDI, "main")).toBeNull();
  });
});

describe("describeWrite (AI-705)", () => {
  it("GivenEachKindOfWrite_WhenDescribed_ThenItIsNamedInWords", () => {
    expect(describeWrite("PUT", "rulesets/7", { name: "protect-main" })).toBe(
      'Ruleset "protect-main"',
    );
    expect(describeWrite("POST", "labels", { name: "agent" })).toBe('Label "agent"');
    expect(describeWrite("PUT", "actions/permissions", {})).toBe("Actions permissions");
    expect(describeWrite("PUT", "vulnerability-alerts", undefined)).toBe("Security settings");
    expect(describeWrite("PATCH", "", { security_and_analysis: {} })).toBe("Security settings");
    expect(describeWrite("PATCH", "", { allow_merge_commit: false })).toBe("Repo settings");
  });

  it("GivenNoRulesetSection_WhenRequiredChecksRead_ThenNull", () => {
    expect(liveRequiredChecks([{ section: "labels", status: "ok", diffs: [] }])).toBeNull();
  });
});

describe("SettingsRollout after GitHub's rate limit (AI-966)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let queue: InMemoryWatchdogQueue;
  const NOW = new Date("2026-12-13T16:10:00.000Z");
  const RESET = new Date("2026-12-13T17:00:00.000Z");
  const record = (version: string) => JSON.stringify({ version, updated: "2026-12-09" });
  const retry = (limitedUntil: Date | null = RESET) => ({
    queue,
    limitedUntil: () => limitedUntil,
    now: () => NOW,
  });
  const limited = {
    status: 403,
    data: { message: "API rate limit exceeded for installation ID 1" },
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB)]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    host.repoFiles.set(WEB.toLowerCase(), new Map([[".andy/baseline.json", record(SHA)]]));
    host.commitRanges.set(`${SHA}...main`, {
      status: "ahead",
      commits: { items: [], complete: true },
    });
    tracker = new InMemoryWorkTracker();
    queue = new InMemoryWatchdogQueue();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
  });

  it("GivenEveryReadRateLimited_WhenRolledOut_ThenARetryIsQueuedAfterTheResetAndNoTicket", async () => {
    seedReads(host, WEB);
    for (const key of [...host.settings.keys()]) host.settings.set(key, limited);
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    const [result] = await rollout.rollOut(SHA, "v1.4.0");
    expect(result).toMatchObject({ repo: WEB, ticket: null, retryAt: "2026-12-13T17:01:00.000Z" });
    expect(await tracker.listTickets("web")).toEqual([]);
    expect([...queue.queued.values()]).toEqual([
      { kind: "settings_retry", projectId: "web", attempt: 2, at: "2026-12-13T17:01:00.000Z" },
    ]);
  });

  it("GivenAThrownRateLimit_WhenAppliedOnALaterTry_ThenTheRetryWaitsLonger", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    vi.spyOn(rollout, "applyTo").mockRejectedValue(
      new Error("API rate limit exceeded: GitHub's limit for the App is used up until 17:00"),
    );
    const result = await rollout.applyRecorded(WEB, "main", 3);
    expect(result).toMatchObject({ result: "failed", ticket: null });
    // Backoff: 1 minute after the reset on the first try, 4 minutes on the third.
    expect([...queue.queued.values()]).toEqual([
      { kind: "settings_retry", projectId: "web", attempt: 4, at: "2026-12-13T17:04:00.000Z" },
    ]);
    expect(await tracker.listTickets("web")).toEqual([]);
  });

  it("GivenNoResetTimeKnown_WhenRateLimited_ThenTheRetryIsAQuarterHourOut", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry(null));
    vi.spyOn(rollout, "applyTo").mockRejectedValue(new Error("secondary rate limit"));
    await rollout.applyRecorded(WEB, "main");
    expect([...queue.queued.values()][0]?.at).toBe("2026-12-13T16:26:00.000Z");
  });

  it("GivenTheLastTryRateLimited_WhenApplied_ThenAndyGetsTheTicket", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    vi.spyOn(rollout, "applyTo").mockRejectedValue(new Error("API rate limit exceeded"));
    const result = await rollout.applyRecorded(WEB, "main", SETTINGS_RETRY_ATTEMPTS_MAX);
    expect(queue.queued.size).toBe(0);
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.title).toBe(NEEDS_YOU_TITLE);
    expect(result && "ticket" in result ? result.ticket : null).toBe(ticket?.key);
  });

  it("GivenATimedOutApply_WhenApplied_ThenAnotherTryIsQueuedAndNoTicket", async () => {
    // AI-1285 (MEDI-60): running out of time is not Andy's task; the queue tries again.
    const rollout = new SettingsRollout(host, tracker, 0, null, retry(null));
    const result = await rollout.applyRecorded(WEB, "main");
    expect(result).toMatchObject({ result: "timed_out", ticket: null });
    expect([...queue.queued.values()]).toEqual([
      { kind: "settings_retry", projectId: "web", attempt: 2, at: "2026-12-13T16:11:00.000Z" },
    ]);
    expect(await tracker.listTickets("web")).toEqual([]);
  });

  it("GivenTheLastTryTimedOut_WhenApplied_ThenAndyGetsTheTicketWithApplySettingsFirst", async () => {
    const rollout = new SettingsRollout(host, tracker, 0, null, retry(null));
    const result = await rollout.applyRecorded(WEB, "main", SETTINGS_RETRY_ATTEMPTS_MAX);
    expect(queue.queued.size).toBe(0);
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.title).toBe(NEEDS_YOU_TITLE);
    expect(result && "ticket" in result ? result.ticket : null).toBe(ticket?.key);
    expect(ticket?.body).toContain(`try ${SETTINGS_RETRY_ATTEMPTS_MAX}`);
    const note = ticket?.needsYouReason?.kind === "system" ? ticket.needsYouReason.note : "";
    expect(note.startsWith("Use Apply settings")).toBe(true);
  });

  it("GivenAMissingPermission403_WhenApplied_ThenAndyIsFlaggedWithThePermissionAndInstallLink", async () => {
    seedReads(host, WEB);
    host.settings.set(`${WEB.toLowerCase()}#rulesets?includes_parents=false`, {
      status: 403,
      data: { message: "Resource not accessible by integration" },
    });
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    await rollout.applyRecorded(WEB, "main");
    expect(queue.queued.size).toBe(0);
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.needsAttention).toBe(true);
    const note = ticket?.needsYouReason?.kind === "system" ? ticket.needsYouReason.note : "";
    expect(note).toContain("Administration");
    expect(note).toContain("https://github.com/settings/installations");
  });

  it("GivenAQueuedRetry_WhenItSucceeds_ThenTheOpenTicketClosesOnItsOwn", async () => {
    // MEDI-37: an earlier failure left the project's ticket open.
    await new SettingsRollout(host, tracker, 0).applyRecorded(WEB, "main");
    const [flagged] = await tracker.listTickets("web");
    expect(flagged?.needsAttention).toBe(true);
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    vi.spyOn(rollout, "applyTo").mockResolvedValue([]);
    const results = await new BaselineSettingsService(tracker, host, rollout).retry("web", 2);
    expect(results).toMatchObject([{ repo: WEB, result: "applied", closedTicket: flagged?.key }]);
    const [after] = await tracker.listTickets("web");
    expect(after?.stage).toBe("done");
    expect(after?.needsAttention).toBe(false);
  });

  it("GivenTheRepoUnreadableForTheLimit_WhenTheRetryArrives_ThenAnotherRetryIsQueued", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    const limitedHost = {
      getRepo: () => Promise.reject(new Error("API rate limit exceeded")),
      listOpenPullRequests: () => Promise.resolve([]),
    };
    expect(
      await new BaselineSettingsService(tracker, limitedHost, rollout).retry("web", 2),
    ).toEqual([]);
    expect([...queue.queued.values()]).toEqual([
      { kind: "settings_retry", projectId: "web", attempt: 3, at: "2026-12-13T17:02:00.000Z" },
    ]);
  });

  const unreadable = {
    getRepo: () => Promise.reject(new Error("API rate limit exceeded")),
    listOpenPullRequests: () => Promise.resolve([]),
  };

  it("GivenTheRepoUnreadableForTheLimitOnTheLastTry_WhenTheRetryArrives_ThenAndyGetsTheTicket", async () => {
    const rollout = new SettingsRollout(host, tracker, undefined, null, retry());
    const service = new BaselineSettingsService(tracker, unreadable, rollout);
    expect(await service.retry("web", SETTINGS_RETRY_ATTEMPTS_MAX)).toEqual([]);
    expect(queue.queued.size).toBe(0);
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.title).toBe(NEEDS_YOU_TITLE);
    expect(ticket?.needsAttention).toBe(true);
    expect(ticket?.body).toContain(WEB);
  });

  it("GivenTheQueueRefusesTheRetry_WhenTheRepoIsUnreadableForTheLimit_ThenAndyGetsTheTicket", async () => {
    const refusing = {
      ...retry(),
      queue: { scheduleCheck: () => Promise.reject(new Error("queue down")) },
    };
    const rollout = new SettingsRollout(host, tracker, undefined, null, refusing);
    expect(await new BaselineSettingsService(tracker, unreadable, rollout).retry("web", 2)).toEqual(
      [],
    );
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.title).toBe(NEEDS_YOU_TITLE);
  });
});
