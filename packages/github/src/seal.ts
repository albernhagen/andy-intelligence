import sodium from "libsodium-wrappers";

/**
 * Seals a secret for GitHub's secrets API (AI-565, ADR-0212): a libsodium sealed box to the
 * target's public key (base64), returned base64. Only the holder of GitHub's private key can open
 * it; this side keeps no key. The plain value never leaves this function except sealed.
 */
export async function sealSecret(publicKeyBase64: string, value: string): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  if (key.length !== sodium.crypto_box_PUBLICKEYBYTES) throw new Error("bad public key length");
  const sealed = sodium.crypto_box_seal(sodium.from_string(value), key);
  return sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
}
