import { describe, expect, it } from "vitest";
import { gitHubRateLimit } from "./rate-limit";

const now = () => new Date("2026-12-06T02:30:00Z");
const refusal = (status: number, headers: Record<string, string>) =>
  Object.assign(new Error("API rate limit exceeded for installation ID 1"), {
    status,
    response: { headers },
  });

describe("gitHubRateLimit (AI-571)", () => {
  it("names the reset time when the primary limit is used up", () => {
    const reset = String(Date.parse("2026-12-06T02:50:00Z") / 1000);
    const err = gitHubRateLimit(
      refusal(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }),
      now,
    );
    expect(err?.code).toBe("rate_limited");
    expect(err?.message).toContain("resets at 02:50 UTC");
  });

  it("reads retry-after for the secondary limit", () => {
    const err = gitHubRateLimit(refusal(429, { "retry-after": "60" }), now);
    expect(err?.message).toContain("resets at 02:31 UTC");
  });

  it("still says rate limited without a usable reset header", () => {
    const err = gitHubRateLimit(refusal(403, { "x-ratelimit-remaining": "0" }), now);
    expect(err?.code).toBe("rate_limited");
    expect(err?.message).not.toContain("resets at");
  });

  it("leaves other refusals alone", () => {
    expect(gitHubRateLimit(refusal(403, { "x-ratelimit-remaining": "4000" }), now)).toBeNull();
    expect(gitHubRateLimit(refusal(404, { "x-ratelimit-remaining": "0" }), now)).toBeNull();
    expect(gitHubRateLimit(new Error("boom"), now)).toBeNull();
    expect(gitHubRateLimit(null, now)).toBeNull();
  });
});
