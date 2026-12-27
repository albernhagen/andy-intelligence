import type { AgentTokenRepoSync, AgentTokenSyncState } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  AGENT_TOKEN_RETRY_MS,
  AGENT_TOKEN_SYNC_MAX_REPOS,
  agentTokenDecision,
  agentTokenFact,
  nextSyncState,
  repoSecretRemoval,
  type RepoSecretRemovalFacts,
  syncOrder,
  syncRecord,
  type RepoSecretPresence,
} from "./agent-token-sync";

const NOW = new Date("2026-12-05T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const both: RepoSecretPresence = { repo: "present", environment: "present" };
const rec = (over: Partial<AgentTokenRepoSync> = {}): AgentTokenRepoSync => ({
  repo: "albernhagen/widgets",
  version: "2",
  at: ago(10 * 60_000),
  written: true,
  problem: null,
  detail: null,
  ...over,
});
const state = (repos: AgentTokenRepoSync[]): AgentTokenSyncState => ({
  token: "stored",
  version: "2",
  checkedAt: NOW.toISOString(),
  repos,
});

describe("agentTokenDecision", () => {
  it("GivenNoRecordOrAnOlderVersion_WhenDecided_ThenWriteOnce", () => {
    expect(agentTokenDecision("2", undefined, both, NOW)).toEqual({
      action: "write",
      reason: "new_version",
    });
    expect(agentTokenDecision("3", rec(), both, NOW)).toEqual({
      action: "write",
      reason: "new_version",
    });
  });

  it("GivenThisVersionWrittenAndBothSecretsPresent_WhenDecided_ThenInSync", () => {
    expect(agentTokenDecision("2", rec(), both, NOW)).toEqual({
      action: "skip",
      reason: "in_sync",
    });
    // A repo with no agent environment yet is in sync until the environment appears.
    expect(
      agentTokenDecision("2", rec(), { repo: "present", environment: "no_environment" }, NOW),
    ).toEqual({ action: "skip", reason: "in_sync" });
    // A presence that can't be read never triggers a write.
    expect(
      agentTokenDecision("2", rec(), { repo: "unknown", environment: "unknown" }, NOW),
    ).toEqual({ action: "skip", reason: "in_sync" });
  });

  it.each([
    ["repo", { repo: "missing", environment: "present" }],
    ["environment", { repo: "present", environment: "missing" }],
  ] as const)("GivenThe%sSecretMissing_WhenDecided_ThenRewriteAtMostHourly", (_l, presence) => {
    expect(agentTokenDecision("2", rec(), presence, NOW)).toEqual({
      action: "skip",
      reason: "waiting",
    });
    expect(agentTokenDecision("2", rec({ at: ago(AGENT_TOKEN_RETRY_MS) }), presence, NOW)).toEqual({
      action: "write",
      reason: "missing",
    });
  });

  it("GivenAFailedWrite_WhenDecided_ThenRetryAtMostHourly", () => {
    const failed = rec({ written: false, problem: "secrets_permission" });
    expect(agentTokenDecision("2", failed, both, NOW).action).toBe("skip");
    expect(
      agentTokenDecision("2", { ...failed, at: ago(AGENT_TOKEN_RETRY_MS) }, both, NOW),
    ).toEqual({ action: "write", reason: "retry" });
  });
});

describe("syncOrder", () => {
  it("GivenRepos_WhenOrdered_ThenNeverTriedFirstThenOldest_Capped", () => {
    const s = state([rec({ repo: "a/new", at: ago(1000) }), rec({ repo: "a/old", at: ago(9000) })]);
    expect(syncOrder(["a/new", "A/Old", "a/none"], s)).toEqual(["a/none", "A/Old", "a/new"]);
    const many = Array.from({ length: AGENT_TOKEN_SYNC_MAX_REPOS + 5 }, (_, i) => `a/r${i}`);
    expect(syncOrder(many, null)).toHaveLength(AGENT_TOKEN_SYNC_MAX_REPOS);
  });
});

describe("syncOrder after checks", () => {
  it("GivenInSyncReposCheckedThisRun_WhenOrderedNext_ThenTheUncheckedOnesComeFirst", () => {
    const repos = Array.from({ length: AGENT_TOKEN_SYNC_MAX_REPOS + 1 }, (_, i) => `a/r${i}`);
    const s = state(repos.map((repo, i) => rec({ repo, at: ago(100_000 - i) })));
    const first = syncOrder(repos, s);
    expect(first).not.toContain(repos.at(-1));
    const next = nextSyncState(s, "stored", "2", [], repos, NOW, first);
    expect(syncOrder(repos, next)[0]).toBe(repos.at(-1));
  });
});

describe("syncRecord", () => {
  it("GivenBothWritten_WhenRecorded_ThenWrittenWithNoProblem", () => {
    expect(
      syncRecord(
        "Albernhagen/Widgets",
        "2",
        { repo: { result: "written" }, environment: { result: "written" } },
        NOW,
      ),
    ).toEqual(rec({ at: NOW.toISOString(), checkedAt: NOW.toISOString() }));
  });

  it("GivenNoEnvironment_WhenRecorded_ThenStillWritten", () => {
    const r = syncRecord(
      "a/b",
      "2",
      { repo: { result: "written" }, environment: { result: "no_environment" } },
      NOW,
    );
    expect(r).toMatchObject({ written: true, problem: null });
  });

  it.each([
    [{ result: "refused", status: 403 }, { result: "written" }, "secrets_permission", null],
    [{ result: "written" }, { result: "refused", status: 403 }, "environments_permission", null],
    [{ result: "error", message: "boom" }, { result: "written" }, "error", "boom"],
    // A 404 (renamed, deleted, uninstalled) is never blamed on a permission.
    [
      { result: "refused", status: 404 },
      { result: "written" },
      "error",
      "GitHub answered 404: the repo may be renamed, deleted or not installed",
    ],
  ] as const)(
    "GivenOutcomes_WhenRecorded_ThenTheProblemIsNamed",
    (repo, environment, problem, detail) => {
      expect(syncRecord("a/b", "2", { repo, environment }, NOW)).toMatchObject({
        written: false,
        problem,
        detail,
      });
    },
  );
});

describe("nextSyncState", () => {
  it("GivenNewRecords_WhenMerged_ThenTheyReplaceOldOnesAndReposWithoutAProjectDrop", () => {
    const prev = state([rec({ repo: "a/kept" }), rec({ repo: "a/gone" }), rec({ repo: "a/b" })]);
    const fresh = rec({ repo: "a/b", version: "3", at: NOW.toISOString() });
    const next = nextSyncState(prev, "stored", "3", [fresh], ["a/kept", "A/B"], NOW);
    expect(next.version).toBe("3");
    expect(next.repos.map((r) => r.repo)).toEqual(["a/b", "a/kept"]);
    expect(next.repos[0]).toEqual(fresh);
  });
});

describe("agentTokenFact", () => {
  it("GivenNoLedger_WhenRead_ThenNotChecked", () => {
    expect(agentTokenFact(null, "a/b")).toEqual({ token: "not_checked", problem: null });
  });

  it("GivenARecordWithAProblem_WhenRead_ThenTheTokenStateAndThatProblem", () => {
    const s = state([rec({ written: false, problem: "environments_permission" })]);
    expect(agentTokenFact(s, "Albernhagen/Widgets")).toEqual({
      token: "stored",
      problem: "environments_permission",
    });
    expect(agentTokenFact({ ...s, token: "not_stored" }, "a/other")).toEqual({
      token: "not_stored",
      problem: null,
    });
  });
});

describe("repoSecretRemoval (AI-1274)", () => {
  const ok: RepoSecretRemovalFacts = {
    presence: { repo: "present", environment: "present", environments: ["agent", "review"] },
    ruled: { agent: true, review: true },
    bareJobs: [],
  };

  it("GivenEveryGuard_WhenJudged_ThenRemove", () => {
    expect(repoSecretRemoval("2", rec(), ok)).toEqual({ remove: true });
  });

  it.each([
    ["already_removed", rec({ repoRemoved: true }), ok],
    ["not_written", rec({ written: false }), ok],
    ["not_written", rec({ version: "1" }), ok],
    ["no_repo_secret", rec(), { ...ok, presence: { ...ok.presence, repo: "unknown" as const } }],
    ["environments", rec(), { ...ok, presence: { ...ok.presence, environments: ["agent"] } }],
    [
      "environments",
      rec(),
      { ...ok, presence: { ...ok.presence, environment: "missing" as const } },
    ],
    ["no_rule", rec(), { ...ok, ruled: { agent: true, review: null } }],
    ["workflows", rec(), { ...ok, bareJobs: null }],
    ["workflows", rec(), { ...ok, bareJobs: ["ci.yml: review"] }],
  ] as const)("GivenAMissingGuard_WhenJudged_ThenKept%s", (reason, record, facts) => {
    expect(repoSecretRemoval("2", record, facts)).toEqual({ remove: false, reason });
  });

  it("GivenTheRepoSecretRemoved_WhenItIsMissing_ThenInSyncNotRewritten", () => {
    const presence = { repo: "missing" as const, environment: "present" as const };
    expect(
      agentTokenDecision(
        "2",
        rec({ repoRemoved: true, at: ago(AGENT_TOKEN_RETRY_MS) }),
        presence,
        NOW,
      ),
    ).toEqual({ action: "skip", reason: "in_sync" });
  });

  it("GivenTheRepoSecretRemoved_WhenNoTokenEnvironmentIsLeft_ThenTheRepoSecretIsWrittenAgain", () => {
    const presence = { repo: "missing" as const, environment: "no_environment" as const };
    expect(agentTokenDecision("2", rec({ repoRemoved: true }), presence, NOW)).toEqual({
      action: "write",
      reason: "restore_repo",
    });
  });

  it("GivenARemovedRepo_WhenRecorded_ThenTheFlagIsKept", () => {
    const written = { result: "written" } as const;
    expect(syncRecord("a/b", "3", { repo: null, environment: written }, NOW, true)).toMatchObject({
      written: true,
      repoRemoved: true,
    });
  });
});
