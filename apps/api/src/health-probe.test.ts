import { describe, expect, it } from "vitest";
import { HEALTH_TRIES, HttpHealthProbe, refusedHealthUrl } from "./health-probe";

const URL_ = "https://trail-log-dev.example.run.app/health";
const noPause = () => Promise.resolve();

describe("refusedHealthUrl (R-AI-768)", () => {
  it.each([
    ["http://app.example.com/health", "not https"],
    ["https://169.254.169.254/health", "not a public host name"],
    ["https://[::1]/health", "not a public host name"],
    ["https://metadata.google.internal/health", "not a public host name"],
    ["https://localhost/health", "not a public host name"],
    ["https://intranet/health", "not a public host name"],
    ["https://app.example.com:8443/health", "on a port"],
    ["https://u:p@app.example.com/health", "has credentials"],
    ["nope", "not a URL"],
  ])("GivenTheUrl%s_WhenChecked_ThenItIsRefused", (url, why) => {
    expect(refusedHealthUrl(url)).toBe(why);
  });

  it("GivenAPublicHttpsHostName_WhenChecked_ThenItIsAllowed", () => {
    expect(refusedHealthUrl(URL_)).toBeNull();
  });
});

describe("HttpHealthProbe", () => {
  it("GivenA200_WhenChecked_ThenOkWithoutFollowingRedirectsOrSendingCredentials", async () => {
    const calls: RequestInit[] = [];
    const probe = new HttpHealthProbe(async (_u, init) => {
      calls.push(init);
      return new Response("ok", { status: 200 });
    }, noPause);

    expect(await probe.check(URL_)).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", redirect: "manual", credentials: "omit" });
  });

  it("GivenA503ThenA200_WhenChecked_ThenTheSecondTryPasses", async () => {
    const statuses = [503, 200];
    const probe = new HttpHealthProbe(
      async () => new Response(null, { status: statuses.shift()! }),
      noPause,
    );
    expect(await probe.check(URL_)).toEqual({ ok: true, status: 200 });
  });

  it("GivenARedirect_WhenChecked_ThenNotCheckedWithoutFollowingIt", async () => {
    let calls = 0;
    const probe = new HttpHealthProbe(async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
    }, noPause);
    expect(await probe.check(URL_)).toMatchObject({ ok: null });
    expect(calls).toBe(1);
  });

  it.each([401, 403, 404])(
    "GivenTheAppAnswers%s_WhenChecked_ThenNotCheckedRatherThanFailed",
    async (status) => {
      const probe = new HttpHealthProbe(async () => new Response(null, { status }), noPause);
      expect(await probe.check(URL_)).toMatchObject({
        ok: null,
        detail: expect.stringContaining(`HTTP ${status}`),
      });
    },
  );

  it("GivenTwo500s_WhenChecked_ThenItFailsAfterBothTries", async () => {
    let calls = 0;
    const probe = new HttpHealthProbe(async () => {
      calls++;
      return new Response(null, { status: 500 });
    }, noPause);
    expect(await probe.check(URL_)).toEqual({
      ok: false,
      detail: `HTTP 500 after ${HEALTH_TRIES} tries`,
    });
    expect(calls).toBe(HEALTH_TRIES);
  });

  it("GivenNetworkErrorsAndTimeouts_WhenChecked_ThenNothingIsCheckedAndItSaysWhich", async () => {
    const timeout = new HttpHealthProbe(async () => {
      throw new DOMException("timed out", "TimeoutError");
    }, noPause);
    expect(await timeout.check(URL_)).toMatchObject({
      ok: null,
      detail: expect.stringContaining("no answer within"),
    });
    const refused = new HttpHealthProbe(async () => {
      throw new TypeError("fetch failed");
    }, noPause);
    expect(await refused.check(URL_)).toMatchObject({
      ok: null,
      detail: expect.stringContaining("request failed"),
    });
  });

  it("GivenAColdStartThatTimesOutThenAnswers_WhenChecked_ThenItPasses", async () => {
    let calls = 0;
    const probe = new HttpHealthProbe(async () => {
      calls++;
      if (calls === 1) throw new DOMException("timed out", "TimeoutError");
      return new Response(null, { status: 200 });
    }, noPause);
    expect(await probe.check(URL_)).toEqual({ ok: true, status: 200 });
  });

  it("GivenA5xxThenATimeout_WhenChecked_ThenItFails", async () => {
    let calls = 0;
    const probe = new HttpHealthProbe(async () => {
      calls++;
      if (calls === 1) return new Response(null, { status: 503 });
      throw new DOMException("timed out", "TimeoutError");
    }, noPause);
    expect(await probe.check(URL_)).toEqual({
      ok: false,
      detail: `HTTP 503 after ${HEALTH_TRIES} tries`,
    });
  });

  it("GivenARefusedUrl_WhenChecked_ThenNoRequestIsMade", async () => {
    let calls = 0;
    const probe = new HttpHealthProbe(async () => {
      calls++;
      return new Response(null, { status: 200 });
    }, noPause);
    expect(await probe.check("https://169.254.169.254/health")).toMatchObject({ ok: null });
    expect(calls).toBe(0);
  });
});
