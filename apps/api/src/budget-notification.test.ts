import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { HostingCost } from "@andy/contracts";
import type { AuthEnv } from "./auth";
import {
  BUDGET_NOTIFICATION_CALLS_PER_HOUR,
  BUDGET_NOTIFICATION_PATH,
  hostingCostFromPush,
  registerBudgetNotification,
} from "./budget-notification";

/** AI-1351: the billing budget's status, pushed by Pub/Sub, becomes this month's hosting cost. */
const NOW = new Date("2026-12-29T19:00:00.000Z");

function push(status: object, publishTime = "2026-12-29T08:12:00.000Z") {
  return {
    message: {
      data: Buffer.from(JSON.stringify(status)).toString("base64"),
      messageId: "1",
      publishTime,
    },
    subscription: "projects/p/subscriptions/budget-notifications-to-api",
  };
}

const STATUS = {
  budgetDisplayName: "andy-intelligence-512400 monthly",
  costAmount: 4.7,
  costIntervalStart: "2026-12-01T08:00:00Z",
  budgetAmount: 10,
  budgetAmountType: "SPECIFIED_AMOUNT",
  currencyCode: "USD",
};

function app(record: (cost: HostingCost) => Promise<boolean> = async () => true) {
  const stored = vi.fn(record);
  const hono = new Hono<AuthEnv>();
  registerBudgetNotification(hono, {
    record: stored,
    verify: async (jwt) => {
      if (jwt !== "good") throw new Error("bad");
    },
    now: () => NOW,
  });
  const call = (body: unknown, auth: string | null = "Bearer good") =>
    hono.request(BUDGET_NOTIFICATION_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify(body),
    });
  return { stored, call };
}

describe("hostingCostFromPush", () => {
  it("GivenABudgetStatus_WhenRead_ThenThisMonthsCostInMicroDollars", () => {
    expect(hostingCostFromPush(push(STATUS))).toEqual({
      month: "2026-12",
      costMicroUsd: 4_700_000,
      budgetMicroUsd: 10_000_000,
      reportedAt: "2026-12-29T08:12:00.000Z",
    });
  });

  it.each([
    ["not a push", { hello: 1 }],
    ["not JSON", { message: { data: "%%%", publishTime: "2026-12-29T08:12:00Z" } }],
    ["no cost", push({ ...STATUS, costAmount: undefined })],
    ["a negative cost", push({ ...STATUS, costAmount: -1 })],
    ["another currency", push({ ...STATUS, currencyCode: "EUR" })],
  ])("GivenAMessageThatIs%s_WhenRead_ThenUnusable", (_name, body) => {
    expect(hostingCostFromPush(body)).toHaveProperty("unusable");
  });
});

describe("budget notification route", () => {
  it("GivenThePushsToken_WhenABudgetStatusArrives_ThenItIsStoredAnd204", async () => {
    const { stored, call } = app();
    const res = await call(push(STATUS));
    expect(res.status).toBe(204);
    expect(stored).toHaveBeenCalledWith(expect.objectContaining({ costMicroUsd: 4_700_000 }));
  });

  it.each([null, "Bearer bad", "Basic good"])(
    "GivenTheAuthorization%s_WhenCalled_Then401AndNothingStored",
    async (auth) => {
      const { stored, call } = app();
      expect((await call(push(STATUS), auth)).status).toBe(401);
      expect(stored).not.toHaveBeenCalled();
    },
  );

  it("GivenAnUnusableMessage_WhenPushed_Then204SoPubSubDoesNotRetryAndNothingStored", async () => {
    const { stored, call } = app();
    expect((await call(push({ ...STATUS, currencyCode: "EUR" }))).status).toBe(204);
    expect(stored).not.toHaveBeenCalled();
  });

  it("GivenTheStoreFails_WhenPushed_Then500SoPubSubRetries", async () => {
    const { call } = app(() => Promise.reject(new Error("down")));
    expect((await call(push(STATUS))).status).toBe(500);
  });

  it("GivenTheHourlyCapIsSpent_WhenPushedAgain_Then429AndNothingStored", async () => {
    const { stored, call } = app();
    for (let i = 0; i < BUDGET_NOTIFICATION_CALLS_PER_HOUR; i++) await call(push(STATUS));
    expect((await call(push(STATUS))).status).toBe(429);
    expect(stored).toHaveBeenCalledTimes(BUDGET_NOTIFICATION_CALLS_PER_HOUR);
  });
});
