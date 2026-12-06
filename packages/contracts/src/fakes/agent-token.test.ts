import { describe, expect, it } from "vitest";
import type { AgentTokenSyncState } from "../entities/agent-token";
import { InMemoryAgentTokenSource, InMemoryAgentTokenSyncLedger } from "./agent-token";

describe("InMemoryAgentTokenSource", () => {
  it("GivenNoVersion_WhenAsked_ThenNull", async () => {
    expect(await new InMemoryAgentTokenSource().latestVersion()).toBeNull();
  });

  it("GivenTwoVersions_WhenRead_ThenTheLatestNumberAndEachValueComeBack", async () => {
    const source = new InMemoryAgentTokenSource();
    source.add("one");
    source.add("two");
    expect(await source.latestVersion()).toBe("2");
    expect(await source.read("1")).toBe("one");
    expect(await source.read("3")).toBeNull();
    expect(source.reads).toEqual(["1", "3"]);
    await expect(source.read("x")).rejects.toThrow();
  });

  it("GivenAFailure_WhenAsked_ThenThrows", async () => {
    const source = new InMemoryAgentTokenSource();
    source.failWith = new Error("down");
    await expect(source.latestVersion()).rejects.toThrow("down");
  });
});

describe("InMemoryAgentTokenSyncLedger", () => {
  const state: AgentTokenSyncState = {
    token: "stored",
    version: "1",
    checkedAt: "2026-12-05T10:00:00.000Z",
    repos: [
      {
        repo: "albernhagen/widgets",
        version: "1",
        at: "2026-12-05T10:00:00.000Z",
        written: true,
        problem: null,
        detail: null,
      },
    ],
  };

  it("GivenNothing_WhenRead_ThenNull_AndAfterPut_ThenACopy", async () => {
    const ledger = new InMemoryAgentTokenSyncLedger();
    expect(await ledger.get()).toBeNull();
    await ledger.put(state);
    const read = await ledger.get();
    expect(read).toEqual(state);
    read!.repos.length = 0;
    expect((await ledger.get())?.repos).toHaveLength(1);
  });

  it("GivenAnInvalidState_WhenPut_ThenRejected", async () => {
    const ledger = new InMemoryAgentTokenSyncLedger();
    await expect(ledger.put({ ...state, version: "v1" })).rejects.toThrow();
    expect(await ledger.get()).toBeNull();
  });
});
