import { describe, expect, it } from "vitest";
import {
  MODEL_MAX_ATTEMPTS,
  MODEL_TIMEOUT_MS,
  type ModelRequest,
  modelTimeoutMs,
} from "./model-gateway";

describe("model-gateway limits (ADR-0028, ADR-0129)", () => {
  const request: ModelRequest = {
    model: "test/model",
    messages: [{ role: "user", content: "Say ok." }],
    maxOutputTokens: 16,
  };

  it("GivenTheLimits_WhenRead_ThenTwoAttemptsAndSixtySeconds", () => {
    expect(MODEL_MAX_ATTEMPTS).toBe(2);
    expect(MODEL_TIMEOUT_MS).toBe(60_000);
  });

  it("GivenNoTimeout_WhenResolved_ThenTheCap", () => {
    expect(modelTimeoutMs(request)).toBe(MODEL_TIMEOUT_MS);
  });

  it("GivenAShorterTimeout_WhenResolved_ThenTheRequests", () => {
    expect(modelTimeoutMs({ ...request, timeoutMs: 5_000 })).toBe(5_000);
  });

  it("GivenALongerTimeout_WhenResolved_ThenCapped", () => {
    expect(modelTimeoutMs({ ...request, timeoutMs: 120_000 })).toBe(MODEL_TIMEOUT_MS);
  });
});
