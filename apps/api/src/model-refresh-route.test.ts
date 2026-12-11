import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "./auth";
import {
  MODEL_REFRESH_CALLS_PER_HOUR,
  MODEL_REFRESH_PATH,
  registerModelRefresh,
  type ProviderRefresh,
} from "./model-refresh";

/** ADR-0273: the weekly model refresh's own scheduled route, once carried by the model check. */
const NOW = new Date("2026-12-14T06:00:00.000Z");
const MODELS: ProviderRefresh[] = [
  { provider: "anthropic", outcome: "refreshed", listed: 3, moves: [] },
];

function app(
  refresh: () => Promise<ProviderRefresh[]> = async () => MODELS,
  verify = async (jwt: string) => {
    if (jwt !== "good") throw new Error("bad");
  },
) {
  const run = vi.fn(refresh);
  const hono = new Hono<AuthEnv>();
  registerModelRefresh(hono, { refresh: run, verify, now: () => NOW });
  const call = (auth?: string) =>
    hono.request(MODEL_REFRESH_PATH, {
      method: "POST",
      headers: auth ? { authorization: auth } : {},
    });
  return { run, call };
}

describe("model refresh route", () => {
  it("GivenTheSchedulersToken_WhenCalled_ThenTheRefreshRunsAndReports", async () => {
    const { run, call } = app();
    const res = await call("Bearer good");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ models: MODELS });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "Bearer bad", "Basic good"])(
    "GivenTheAuthorization%s_WhenCalled_Then401AndNoRefresh",
    async (auth) => {
      const { run, call } = app();
      expect((await call(auth)).status).toBe(401);
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("GivenARefreshStillRunning_WhenCalledAgain_ThenBusyAndItRunsOnce", async () => {
    let release!: () => void;
    const { run, call } = app(
      () =>
        new Promise<ProviderRefresh[]>((resolve) => {
          release = () => resolve(MODELS);
        }),
    );
    const first = call("Bearer good");
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(await (await call("Bearer good")).json()).toEqual({ outcome: "busy" });
    release();
    expect((await first).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("GivenTheRefreshThrows_WhenCalled_Then500AndTheNextCallRunsAgain", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { run, call } = app(async () => {
      throw new Error("broke");
    });
    expect((await call("Bearer good")).status).toBe(500);
    expect((await call("Bearer good")).status).toBe(500);
    expect(run).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it("GivenTooManyCallsInAnHour_WhenCalledAgain_Then429", async () => {
    const { run, call } = app();
    for (let i = 0; i < MODEL_REFRESH_CALLS_PER_HOUR; i++) await call("Bearer good");
    expect((await call("Bearer good")).status).toBe(429);
    expect(run).toHaveBeenCalledTimes(MODEL_REFRESH_CALLS_PER_HOUR);
  });
});
