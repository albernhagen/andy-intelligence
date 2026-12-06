import { describe, expect, it, vi } from "vitest";
import { SecretManagerAgentTokenSource, type AgentTokenSecretClient } from "./agent-token-store";

const P = "projects/p1/secrets/claude-code-oauth-token/versions";

function client(over: Partial<AgentTokenSecretClient> = {}): AgentTokenSecretClient {
  return {
    getSecretVersion: vi.fn(async () => [{ name: `${P}/3`, state: "ENABLED" }] as [never]),
    accessSecretVersion: vi.fn(
      async () => [{ payload: { data: Buffer.from("sk-ant-oat01-x\n") } }] as [never],
    ),
    ...over,
  };
}

describe("SecretManagerAgentTokenSource", () => {
  it("GivenAnEnabledLatest_WhenAsked_ThenItsNumberWithoutReadingTheValue", async () => {
    const c = client();
    expect(await new SecretManagerAgentTokenSource("p1", c).latestVersion()).toBe("3");
    expect(c.getSecretVersion).toHaveBeenCalledWith({ name: `${P}/latest` });
    expect(c.accessSecretVersion).not.toHaveBeenCalled();
  });

  it.each([
    ["disabled", async () => [{ name: `${P}/3`, state: "DISABLED" }] as [never]],
    [
      "missing",
      async () => {
        throw Object.assign(new Error("nf"), { code: 5 });
      },
    ],
    ["unnamed", async () => [{ name: null, state: "ENABLED" }] as [never]],
  ])("GivenALatestThatIs%s_WhenAsked_ThenNull", async (_label, getSecretVersion) => {
    const source = new SecretManagerAgentTokenSource("p1", client({ getSecretVersion }));
    expect(await source.latestVersion()).toBeNull();
  });

  it("GivenAnOtherFailure_WhenAsked_ThenThrows", async () => {
    const getSecretVersion = async () => {
      throw Object.assign(new Error("denied"), { code: 7 });
    };
    await expect(
      new SecretManagerAgentTokenSource("p1", client({ getSecretVersion })).latestVersion(),
    ).rejects.toThrow("denied");
  });

  it("GivenAVersion_WhenRead_ThenThatVersionsValueTrimmed", async () => {
    const c = client();
    expect(await new SecretManagerAgentTokenSource("p1", c).read("3")).toBe("sk-ant-oat01-x");
    expect(c.accessSecretVersion).toHaveBeenCalledWith({ name: `${P}/3` });
  });

  it("GivenAnEmptyOrMissingVersion_WhenRead_ThenNull_AndABadVersionThrows", async () => {
    const empty = client({
      accessSecretVersion: async () => [{ payload: { data: " " } }] as [never],
    });
    expect(await new SecretManagerAgentTokenSource("p1", empty).read("1")).toBeNull();
    const gone = client({
      accessSecretVersion: async () => {
        throw Object.assign(new Error("nf"), { code: 5 });
      },
    });
    expect(await new SecretManagerAgentTokenSource("p1", gone).read("1")).toBeNull();
    await expect(
      new SecretManagerAgentTokenSource("p1", client()).read("latest"),
    ).rejects.toThrow();
  });
});
