// Node.js crypto adapter for local development and Phase-0 tests.
// Production adapters (Cloudflare Workers WebCrypto, Supabase Deno)
// implement the same async interface; nothing here is shipped as a
// production key holder. Test master keys are random per run.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export function createNodeCryptoAdapter(keyring) {
  // keyring: { [version: number]: Buffer(32) }
  function keyFor(version) {
    const k = keyring[version];
    if (!k || k.length !== 32) throw new Error("missing/invalid master key version " + version);
    return k;
  }
  return {
    async encrypt(plaintextUtf8, keyVersion = 1) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", keyFor(keyVersion), nonce);
      const ct = Buffer.concat([cipher.update(String(plaintextUtf8), "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return {
        nonceB64: nonce.toString("base64"),
        ciphertextB64: Buffer.concat([ct, tag]).toString("base64"),
      };
    },
    async decrypt({ nonceB64, ciphertextB64 }, keyVersion = 1) {
      const combined = Buffer.from(ciphertextB64, "base64");
      const tag = combined.subarray(combined.length - 16);
      const ct = combined.subarray(0, combined.length - 16);
      const decipher = createDecipheriv("aes-256-gcm", keyFor(keyVersion), Buffer.from(nonceB64, "base64"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    },
  };
}

export async function sha256HexNode(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

export function randomMasterKey() {
  return randomBytes(32);
}
