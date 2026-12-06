import { readFileSync } from "node:fs";
import {
  BaselineConfig,
  InMemoryBaselineConfigStore,
  InMemoryCodeHost,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { CONFIG_FILES } from "../../../../platform/baseline/github.mjs";
import { BASELINE_SOURCE } from "./registration";
import {
  MAX_ROLLOUT_REPOS,
  NEEDS_YOU_TITLE,
  SettingsRollout,
  rolloutRepos,
} from "./settings-rollout";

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
    // AI-585: the project's baseline config shapes its rulesets.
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
      { repo: WEB, result: "applied", sections: [{ section: "repo", status: "ok", diffs: [] }] },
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
    await expect(rollout.applyTo(BASELINE_SOURCE, {} as never)).rejects.toThrow(/never writes/);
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
