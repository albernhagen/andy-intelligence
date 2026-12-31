import {
  InMemoryAgentTokenSource,
  InMemoryAgentTokenSyncLedger,
  InMemoryCodeHost,
  type Project,
} from "@andy/contracts";
import { AGENT_TOKEN_RETRY_MS, AGENT_TOKEN_SYNC_MAX_REPOS } from "@andy/domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "../auth";
import {
  AGENT_TOKEN_SYNC_CALLS_PER_HOUR,
  AGENT_TOKEN_SYNC_PATH,
  AgentTokenSync,
  readSecretPresence,
  registerAgentTokenSync,
  type AgentTokenSyncRouteDeps,
} from "./agent-token-sync";
import { BASELINE_SOURCE } from "./registration";

const A = "albernhagen/widgets";
const B = "albernhagen/gadgets";
const TOKEN = "sk-ant-oat01-test-token";
const SECRET = "actions/secrets/CLAUDE_CODE_OAUTH_TOKEN";
const ENV = "environments/agent";
const ENV_SECRET = `${ENV}/secrets/CLAUDE_CODE_OAUTH_TOKEN`;

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});
const project = (id: string, repos: string[]) => ({ id, repos }) as unknown as Project;

function setup(repos = [A, B]) {
  const host = new InMemoryCodeHost([repo(A), repo(B), repo(BASELINE_SOURCE)]);
  // Both repos have the agent environment; no secrets yet.
  for (const r of repos) host.settings.set(`${r}#${ENV}`, { status: 200, data: {} });
  const source = new InMemoryAgentTokenSource();
  const ledger = new InMemoryAgentTokenSyncLedger();
  let now = new Date("2026-12-05T12:00:00.000Z");
  const tracker = {
    listProjects: vi.fn(async () => [
      project("ai", [BASELINE_SOURCE]),
      ...repos.map((r, i) => project(`p${i}`, [r])),
    ]),
  };
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  const job = new AgentTokenSync({ codeHost: host, tracker, source, ledger, now: () => now });
  const advance = (ms: number) => (now = new Date(now.getTime() + ms));
  const present = (r: string) => {
    host.settings.set(`${r}#${SECRET}`, { status: 200, data: {} });
    host.settings.set(`${r}#${ENV_SECRET}`, { status: 200, data: {} });
  };
  return { host, source, ledger, job, advance, present, logs };
}

describe("AgentTokenSync", () => {
  it("GivenNoTokenStored_WhenRun_ThenNothingIsWrittenAndTheLedgerSaysNotStored", async () => {
    const { host, ledger, job } = setup();
    expect(await job.run()).toMatchObject({ token: "not_stored", results: [] });
    expect(host.agentTokenWrites).toEqual([]);
    expect((await ledger.get())?.token).toBe("not_stored");
  });

  it("GivenATokenAndTwoRepos_WhenRun_ThenBothSecretsOnEachProjectRepoButNeverTheSource", async () => {
    const { host, source, ledger, job } = setup();
    source.add(TOKEN);
    const report = await job.run();
    expect(report.token).toBe("stored");
    expect(host.agentTokenWrites.map((w) => w.key).sort()).toEqual([
      `${B}#agent`,
      `${B}#repo`,
      `${A}#agent`,
      `${A}#repo`,
    ]);
    expect(host.agentTokenWrites.every((w) => w.value === TOKEN)).toBe(true);
    expect(source.reads).toEqual(["1"]); // read once per run
    const state = await ledger.get();
    expect(state?.repos.map((r) => [r.repo, r.version, r.written])).toEqual(
      expect.arrayContaining([
        [A, "1", true],
        [B, "1", true],
      ]),
    );
    expect(JSON.stringify(state)).not.toContain(TOKEN);
  });

  it("GivenEverythingWritten_WhenRunAgain_ThenNothingIsWrittenOrRead", async () => {
    const { host, source, job, present } = setup();
    source.add(TOKEN);
    await job.run();
    present(A);
    present(B);
    host.agentTokenWrites.length = 0;
    await job.run();
    expect(host.agentTokenWrites).toEqual([]);
    expect(source.reads).toEqual(["1"]);
  });

  it("GivenANewTokenVersion_WhenRun_ThenEveryRepoIsRewrittenOnce", async () => {
    const { host, source, job, present } = setup();
    source.add(TOKEN);
    await job.run();
    present(A);
    present(B);
    source.add("sk-ant-oat01-rotated");
    host.agentTokenWrites.length = 0;
    await job.run();
    expect(host.agentTokenWrites).toHaveLength(4);
    expect(host.agentTokenWrites.every((w) => w.value === "sk-ant-oat01-rotated")).toBe(true);
    host.agentTokenWrites.length = 0;
    await job.run();
    expect(host.agentTokenWrites).toEqual([]);
  });

  it("GivenASecretDeletedByHand_WhenRun_ThenRewrittenAfterTheRetryWait", async () => {
    const { host, source, job, present, advance } = setup([A]);
    source.add(TOKEN);
    await job.run();
    present(A);
    host.settings.set(`${A}#${SECRET}`, { status: 404, data: null });
    host.agentTokenWrites.length = 0;
    await job.run();
    expect(host.agentTokenWrites).toEqual([]);
    advance(AGENT_TOKEN_RETRY_MS);
    await job.run();
    expect(host.agentTokenWrites.map((w) => w.key)).toEqual([`${A}#repo`, `${A}#agent`]);
  });

  it("GivenNoAgentEnvironment_WhenRun_ThenOnlyTheRepoSecretIsWritten", async () => {
    const { host, source, job } = setup([A]);
    host.settings.delete(`${A}#${ENV}`);
    source.add(TOKEN);
    await job.run();
    expect(host.agentTokenWrites.map((w) => w.key)).toEqual([`${A}#repo`]);
  });

  it("GivenTheAppLacksSecretsWrite_WhenRun_ThenTheProblemIsRecordedAndRetriedHourly", async () => {
    const { host, source, ledger, job, advance } = setup([A]);
    host.agentTokenAnswers.set(`${A}#repo`, { result: "refused", status: 403 });
    source.add(TOKEN);
    await job.run();
    expect((await ledger.get())?.repos[0]).toMatchObject({
      written: false,
      problem: "secrets_permission",
    });
    host.agentTokenAnswers.delete(`${A}#repo`);
    await job.run();
    expect(host.agentTokenWrites.filter((w) => w.key === `${A}#repo`)).toEqual([]);
    advance(AGENT_TOKEN_RETRY_MS);
    await job.run();
    expect((await ledger.get())?.repos[0]).toMatchObject({ written: true, problem: null });
  });

  it("GivenAWriteThrows_WhenRun_ThenTheOtherReposStillGetWrittenAndNoTokenIsLogged", async () => {
    const { host, source, ledger, job, logs } = setup();
    const write = host.writeAgentToken.bind(host);
    host.writeAgentToken = async (r, t, v) => {
      if (r === A) throw new Error("boom");
      return write(r, t, v);
    };
    source.add(TOKEN);
    await job.run();
    const state = await ledger.get();
    expect(state?.repos.find((r) => r.repo === A)).toMatchObject({
      written: false,
      problem: "error",
      detail: "boom",
    });
    expect(state?.repos.find((r) => r.repo === B)?.written).toBe(true);
    expect(logs.mock.calls.flat().join("\n")).not.toContain(TOKEN);
  });

  it("GivenTheTokenCantBeRead_WhenRun_ThenUnreadableAndNothingWritten", async () => {
    const { host, source, ledger, job } = setup();
    source.add(TOKEN);
    source.failWith = new Error("denied");
    expect((await job.run()).token).toBe("unreadable");
    expect(host.agentTokenWrites).toEqual([]);
    expect((await ledger.get())?.token).toBe("unreadable");
  });

  it("GivenMoreReposThanTheCapAllInSync_WhenALateOneLosesItsSecret_ThenALaterRunRestoresIt", async () => {
    const many = Array.from(
      { length: AGENT_TOKEN_SYNC_MAX_REPOS + 1 },
      (_, i) => `albernhagen/r${i}`,
    );
    const host = new InMemoryCodeHost(many.map(repo));
    const source = new InMemoryAgentTokenSource();
    const ledger = new InMemoryAgentTokenSyncLedger();
    let now = new Date("2026-12-05T12:00:00.000Z");
    const job = new AgentTokenSync({
      codeHost: host,
      tracker: { listProjects: async () => many.map((r, i) => project(`p${i}`, [r])) },
      source,
      ledger,
      now: () => now,
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    source.add(TOKEN);
    await job.run();
    now = new Date(now.getTime() + 60_000);
    await job.run(); // the last repo, written now; everyone in sync
    const last = many.at(-1)!;
    host.settings.set(`${last}#${SECRET}`, { status: 404, data: null });
    host.agentTokenWrites.length = 0;
    for (let i = 0; i < 3; i++) {
      now = new Date(now.getTime() + AGENT_TOKEN_RETRY_MS);
      await job.run();
    }
    expect(host.agentTokenWrites.map((w) => w.key)).toContain(`${last}#repo`);
  });

  it("GivenTheDeadlinePassed_WhenRun_ThenRemainingReposWaitForTheNextRun", async () => {
    const { host, source, ledger } = setup();
    source.add(TOKEN);
    const job = new AgentTokenSync({
      codeHost: host,
      tracker: { listProjects: async () => [project("p", [A]), project("q", [B])] },
      source,
      ledger,
      deadlineMs: 0,
    });
    const report = await job.run();
    expect(report.results.every((r) => r.decision.reason === "deadline")).toBe(true);
    expect(host.agentTokenWrites).toEqual([]);
  });
});

describe("AgentTokenSync with a review environment (AI-1268)", () => {
  it("GivenAReviewEnvironmentAddedAfterAWrite_WhenRunAnHourLater_ThenItGetsTheTokenToo", async () => {
    const { host, source, job, advance } = setup([A]);
    source.add(TOKEN);
    await job.run();
    host.settings.set(`${A}#environments/review`, { status: 200, data: {} });
    advance(AGENT_TOKEN_RETRY_MS);
    await job.run();
    expect(host.agentTokenWrites.map((w) => w.key)).toEqual([
      `${A}#repo`,
      `${A}#agent`,
      `${A}#repo`,
      `${A}#agent`,
      `${A}#review`,
    ]);
  });

  it("GivenTheReviewWriteRefused_WhenRun_ThenTheRecordNamesTheEnvironmentsGrant", async () => {
    const { host, source, ledger, job } = setup([A]);
    host.settings.set(`${A}#environments/review`, { status: 200, data: {} });
    host.agentTokenAnswers.set(`${A}#review`, { result: "refused", status: 403 });
    source.add(TOKEN);
    await job.run();
    expect((await ledger.get())?.repos[0]).toMatchObject({
      written: false,
      problem: "environments_permission",
    });
  });
});

describe("AgentTokenSync removes the repo token (AI-1274)", () => {
  const RULES = (env: string) => `environments/${env}/deployment_protection_rules`;
  const GUARDED =
    "jobs:\n  r:\n    environment: review\n    steps:\n      - run: x ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n";
  const BARE = "jobs:\n  r:\n    steps:\n      - run: x ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n";

  function ready(workflow = GUARDED) {
    const t = setup([A]);
    t.host.settings.set(`${A}#environments/review`, { status: 200, data: {} });
    for (const env of ["agent", "review"]) {
      t.host.settings.set(`${A}#${RULES(env)}`, {
        status: 200,
        data: { custom_deployment_protection_rules: [{ app: { id: 42 } }] },
      });
    }
    t.host.files.set(".github/workflows/review.yml", workflow);
    const job = new AgentTokenSync({
      codeHost: t.host,
      tracker: { listProjects: async () => [project("p0", [A])] },
      source: t.source,
      ledger: t.ledger,
      now: () => new Date("2026-12-05T12:00:00.000Z"),
      appId: async () => "42",
    });
    t.source.add(TOKEN);
    return { ...t, job };
  }

  it("GivenEveryGuardHolds_WhenRunAfterTheWrite_ThenTheRepoSecretIsDeletedAndNeverRewritten", async () => {
    const { host, ledger, job } = ready();
    await job.run(); // writes repo, agent, review
    await job.run(); // in sync: checks and removes
    expect(host.agentTokenDeletes).toEqual([A]);
    expect((await ledger.get())?.repos[0]).toMatchObject({ repoRemoved: true, written: true });
    const writes = host.agentTokenWrites.length;
    await job.run(); // repo secret now missing: expected, nothing written
    expect(host.agentTokenWrites.length).toBe(writes);
  });

  it("GivenAWorkflowReadingTheTokenBare_WhenChecked_ThenTheRepoSecretStays", async () => {
    const { host, ledger, job } = ready(BARE);
    await job.run();
    await job.run();
    expect(host.agentTokenDeletes).toEqual([]);
    expect((await ledger.get())?.repos[0]?.repoRemoved).toBeUndefined();
  });

  it("GivenReviewWithoutTheAppRule_WhenChecked_ThenTheRepoSecretStays", async () => {
    const { host, job } = ready();
    host.settings.set(`${A}#${RULES("review")}`, {
      status: 200,
      data: { custom_deployment_protection_rules: [{ app: { id: 7 } }] },
    });
    await job.run();
    await job.run();
    expect(host.agentTokenDeletes).toEqual([]);
  });

  it("GivenAKeptSecret_WhenRunAgainTheSameDay_ThenTheChecksAreNotRepeated", async () => {
    const { host, job } = ready(BARE);
    await job.run();
    await job.run();
    const reads = host.settingReads.filter((r) => r.includes("deployment_protection_rules")).length;
    await job.run();
    expect(host.settingReads.filter((r) => r.includes("deployment_protection_rules")).length).toBe(
      reads,
    );
  });

  it("GivenTheEnvironmentsDeletedAfterRemoval_WhenRun_ThenTheRepoSecretIsWrittenAgain", async () => {
    const { host, ledger, job } = ready();
    await job.run();
    await job.run();
    for (const env of ["agent", "review"]) {
      host.settings.set(`${A}#environments/${env}`, { status: 404, data: null });
    }
    const before = host.agentTokenWrites.length;
    await job.run();
    expect(host.agentTokenWrites.slice(before).map((w) => w.key)).toEqual([`${A}#repo`]);
    expect((await ledger.get())?.repos[0]?.repoRemoved).toBeUndefined();
  });

  it("GivenANewTokenVersionAfterRemoval_WhenRun_ThenOnlyTheEnvironmentsAreWritten", async () => {
    const { host, source, job } = ready();
    await job.run();
    await job.run();
    source.add("sk-ant-oat01-second");
    const before = host.agentTokenWrites.length;
    await job.run();
    expect(host.agentTokenWrites.slice(before).map((w) => w.key)).toEqual([
      `${A}#agent`,
      `${A}#review`,
    ]);
  });
});

describe("readSecretPresence", () => {
  it("GivenReadsAnswered_WhenRead_ThenEachSecretsPresence", async () => {
    const host = new InMemoryCodeHost([repo(A)]);
    expect(await readSecretPresence(host, A)).toEqual({
      repo: "missing",
      environment: "no_environment",
      environments: [],
    });
    host.settings.set(`${A}#${SECRET}`, { status: 200, data: {} });
    host.settings.set(`${A}#${ENV}`, { status: 200, data: {} });
    expect(await readSecretPresence(host, A)).toEqual({
      repo: "present",
      environment: "missing",
      environments: ["agent"],
    });
    host.settings.set(`${A}#${SECRET}`, { status: 403, data: null });
    host.settings.set(`${A}#${ENV}`, { status: 403, data: null });
    expect(await readSecretPresence(host, A)).toEqual({
      repo: "unknown",
      environment: "unknown",
      environments: [],
    });
  });

  it("GivenAgentAndReviewEnvironments_WhenOnlyAgentHoldsIt_ThenMissingAndBothListed", async () => {
    const host = new InMemoryCodeHost([repo(A)]);
    host.settings.set(`${A}#${ENV}`, { status: 200, data: {} });
    host.settings.set(`${A}#${ENV_SECRET}`, { status: 200, data: {} });
    host.settings.set(`${A}#environments/review`, { status: 200, data: {} });
    expect(await readSecretPresence(host, A)).toEqual({
      repo: "missing",
      environment: "missing",
      environments: ["agent", "review"],
    });
  });
});

describe("POST /jobs/agent-token-sync", () => {
  function app(
    run = vi.fn(async () => ({ token: "stored" as const, version: "1", results: [] })),
    sweep?: AgentTokenSyncRouteDeps["sweep"],
    reviews?: AgentTokenSyncRouteDeps["reviews"],
  ) {
    const hono = new Hono<AuthEnv>();
    const verify = vi.fn(async (t: string) => {
      if (t !== "good") throw new Error("bad");
    });
    registerAgentTokenSync(hono, {
      job: { run },
      verify,
      ...(sweep ? { sweep } : {}),
      ...(reviews ? { reviews } : {}),
    });
    const call = (token?: string) =>
      hono.request(AGENT_TOKEN_SYNC_PATH, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, run };
  }

  it("GivenNoOrABadToken_WhenCalled_Then401AndNoRun", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { call, run } = app();
    expect((await call()).status).toBe(401);
    expect((await call("bad")).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it("GivenTheSchedulersToken_WhenCalled_ThenCountsOnlyAndCappedPerHour", async () => {
    const { call } = app();
    const res = await call("good");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      token: "stored",
      version: "1",
      written: 0,
      failed: 0,
      runGates: null,
    });
    for (let i = 1; i < AGENT_TOKEN_SYNC_CALLS_PER_HOUR; i++) await call("good");
    expect((await call("good")).status).toBe(429);
  });

  it("GivenTheRunThrows_WhenCalled_Then500", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { call } = app(
      vi.fn(async () => {
        throw new Error("ledger down");
      }),
    );
    expect((await call("good")).status).toBe(500);
  });

  it("GivenTheSecretsCheckSweep_WhenCalled_ThenItRunsOnTheSameCallAndItsCountsComeBack", async () => {
    const counts = {
      repos: 1,
      read: 1,
      runs: 1,
      approved: 1,
      refused: 0,
      notPosted: 0,
      failed: 0,
      capped: false,
    };
    const { call } = app(undefined, { run: vi.fn(async () => counts) });
    const res = await call("good");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ written: 0, runGates: counts });
  });

  it("GivenTheLostReviewSweep_WhenCalled_ThenItRunsOnTheSameCallAndNeverFailsIt", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const reviews = vi.fn(() => Promise.reject(new Error("store down")));
    expect((await app(undefined, undefined, reviews).call("good")).status).toBe(200);
    expect(reviews).toHaveBeenCalledTimes(1);
  });

  it("GivenTheSweepThrows_WhenCalled_ThenTheSyncStillAnswers200", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { call } = app(undefined, {
      run: vi.fn(async () => {
        throw new Error("no projects");
      }),
    });
    const res = await call("good");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ runGates: null });
  });
});
