import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResendNotifier, emailConfigFromEnv } from "./notifier-email";
import { startFakeEmailServer, type FakeEmailServer } from "./notify-test-server";

describe("emailConfigFromEnv", () => {
  it("GivenNoKey_WhenRead_ThenNullAndEmailNotConfiguredIsLogged", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(emailConfigFromEnv({ EMAIL_FROM: "a@x.test", EMAIL_TO: "b@x.test" })).toEqual({
      config: null,
      problem: "not_configured",
    });
    const line = JSON.parse(String(log.mock.calls[0]?.[0])) as {
      message: string;
      missing: string[];
    };
    expect(line.message).toMatch(/^email not configured/);
    expect(line.missing).toEqual(["RESEND_API_KEY"]);
    log.mockRestore();
  });

  it("GivenKeyAndBothAddresses_WhenRead_ThenTheTrimmedConfig", () => {
    expect(
      emailConfigFromEnv({
        RESEND_API_KEY: " re_abc_123\n",
        EMAIL_FROM: "a@x.test",
        EMAIL_TO: "b@x.test",
      }),
    ).toEqual({
      config: { apiKey: "re_abc_123", from: "a@x.test", to: "b@x.test" },
      problem: null,
    });
  });

  // AI-479: the secret once held pasted shell text, and `new Resend()` crashed startup on it.
  it.each([
    [
      "pasted command text",
      "pbpaste | gcloud secrets versions add resend-api-key\npbcopy < /dev/null",
    ],
    ["an inner newline", "re_abc\nre_def"],
    ["an inner space", "re_abc def"],
    ["a tab", "re_abc\tdef"],
    ["no re_ prefix", "sk_abc123"],
    ["the prefix alone", "re_"],
    ["a non-ASCII character", "re_abcé"],
    ["a control character", "re_abc\u0007"],
  ])("GivenAKeyWith %s_WhenRead_ThenEmailIsOffAndTheKeyIsNotLogged", (_, key) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(
      emailConfigFromEnv({ RESEND_API_KEY: key, EMAIL_FROM: "a@x.test", EMAIL_TO: "b@x.test" }),
    ).toEqual({ config: null, problem: "key_invalid" });
    const raw = String(log.mock.calls[0]?.[0]);
    expect((JSON.parse(raw) as { message: string }).message).toBe("email off: key invalid");
    if (key.trim().length > 3) expect(raw).not.toContain(key.trim());
    log.mockRestore();
  });

  it("GivenAValidKey_WhenTheNotifierIsBuilt_ThenItDoesNotThrow", () => {
    const env = emailConfigFromEnv({
      RESEND_API_KEY: "re_Ab1-_x.Y",
      EMAIL_FROM: "a@x.test",
      EMAIL_TO: "b@x.test",
    });
    expect(env.config).not.toBeNull();
    expect(() => new ResendNotifier(env.config!)).not.toThrow();
  });
});

describe("ResendNotifier", () => {
  let server: FakeEmailServer;
  beforeEach(async () => (server = await startFakeEmailServer()));
  afterEach(() => server.close());

  const notifier = () =>
    new ResendNotifier({
      apiKey: "re_test",
      from: "a@x.test",
      to: "b@x.test",
      baseUrl: server.baseUrl,
    });

  it("GivenANotice_WhenSent_ThenOnePlainTextEmailWithTheKeyAsBearer", async () => {
    await notifier().notify({ title: "Subject", body: "Body", urgency: "normal" });
    expect(server.requests).toHaveLength(1);
    const [req] = server.requests;
    expect(req?.path).toBe("/emails");
    expect(req?.authorization).toBe("Bearer re_test");
    expect(req?.body).toMatchObject({
      from: "a@x.test",
      to: ["b@x.test"],
      subject: "Subject",
      text: "Body",
    });
    expect(req?.body).not.toHaveProperty("html");
  });

  it("GivenTheProviderRefuses_WhenSent_ThenItThrowsWithoutTheKey", async () => {
    server.status = 422;
    const err = await notifier()
      .notify({ title: "S", body: "B", urgency: "normal" })
      .catch((e: unknown) => e as Error);
    expect(String(err)).toContain("email provider refused the send");
    expect(String(err)).not.toContain("re_test");
  });
});
