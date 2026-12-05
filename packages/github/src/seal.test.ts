import sodium from "libsodium-wrappers";
import { describe, expect, it } from "vitest";
import { sealSecret } from "./seal";

describe("sealSecret", () => {
  it("GivenAPublicKey_WhenSealed_ThenOnlyItsPrivateKeyOpensIt", async () => {
    await sodium.ready;
    const pair = sodium.crypto_box_keypair();
    const pub = sodium.to_base64(pair.publicKey, sodium.base64_variants.ORIGINAL);
    const sealed = await sealSecret(pub, "sk-ant-oat01-test");
    expect(sealed).not.toContain("sk-ant");
    const opened = sodium.crypto_box_seal_open(
      sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL),
      pair.publicKey,
      pair.privateKey,
    );
    expect(sodium.to_string(opened)).toBe("sk-ant-oat01-test");
  });

  it("GivenAKeyOfTheWrongLength_WhenSealed_ThenThrows", async () => {
    await expect(sealSecret(Buffer.from("short").toString("base64"), "x")).rejects.toThrow(
      /length/,
    );
  });
});
