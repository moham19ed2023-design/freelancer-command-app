// Per-owner credential vault on top of the repository + an injected
// crypto adapter. Rows store ciphertext only; plaintext exists only in
// worker memory for the duration of one decrypt call.
import { newId } from "./util.js";
import { NotFoundError } from "./contracts.js";

export function createVault({ store, cryptoAdapter, now = () => new Date().toISOString(), keyVersion = 1 }) {
  async function encryptWith(plaintext, version) {
    // Envelope-ready: each call uses a fresh nonce from the adapter and
    // stamps the exact key version used, so rotation never rewrites
    // rows it did not touch.
    return cryptoAdapter.encrypt(String(plaintext), version);
  }
  return {
    _encryptWith: encryptWith,
    async encryptWithKeyVersion(plaintext, version) { return encryptWith(plaintext, version); },
    async put(ownerKind, ownerId, label, plaintext) {
      const enc = await cryptoAdapter.encrypt(String(plaintext), keyVersion);
      const row = {
        id: newId("cred"),
        ownerKind, ownerId, label,
        hint: String(plaintext).slice(-4),
        nonceB64: enc.nonceB64, ciphertextB64: enc.ciphertextB64,
        keyVersion, createdAt: now(),
      };
      await store.putCredential(row);
      return { id: row.id, ownerKind, ownerId, label, hint: row.hint, keyVersion };
    },
    async getPlaintext(id, ownerKind, ownerId) {
      const row = await store.getCredential(id);
      if (!row || row.ownerKind !== ownerKind || row.ownerId !== ownerId) {
        throw new NotFoundError("credential not found for owner");
      }
      return cryptoAdapter.decrypt({ nonceB64: row.nonceB64, ciphertextB64: row.ciphertextB64 }, row.keyVersion);
    },
    async listMasked(ownerKind, ownerId) {
      const rows = await store.listCredentials(ownerKind, ownerId);
      return rows.map((r) => ({ id: r.id, label: r.label, hint: r.hint, keyVersion: r.keyVersion, createdAt: r.createdAt }));
    },
    async remove(id, ownerKind, ownerId) {
      const row = await store.getCredential(id);
      if (!row || row.ownerKind !== ownerKind || row.ownerId !== ownerId) {
        throw new NotFoundError("credential not found for owner");
      }
      await store.deleteCredential(id);
    },
  };
}
