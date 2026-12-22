import { generateKeyPairSync } from "node:crypto";
import { BASELINE_SOURCE_REPO } from "@andy/domain";
import { describe, expect, it } from "vitest";
import { gitHubCodeHost } from "./connection";

// AI-448: the factory-built host never writes settings on the baseline source repo.
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

describe("gitHubCodeHost", () => {
  it("GivenTheBaselineSourceRepo_WhenASettingIsWritten_ThenItIsRefusedBeforeAnyCall", async () => {
    const host = gitHubCodeHost({
      appId: "1",
      slug: "andy-intelligence",
      clientId: "c",
      owner: "albernhagen",
      privateKey,
      webhookSecret: "w",
      connectedAt: "2026-01-01T00:00:00.000Z",
    });
    await expect(
      host.writeRepoSetting(BASELINE_SOURCE_REPO, "PUT", "vulnerability-alerts"),
    ).rejects.toThrow(/source repo/);
  });
});
