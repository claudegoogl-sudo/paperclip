import { createHmac, timingSafeEqual } from "node:crypto";
import { deriveLocalEncryptedInstanceSecret } from "../secrets/local-encrypted-provider.js";
import { SECRET_VALUE_MAC_PENDING, type PreparedSecretVersion } from "../secrets/types.js";

// A fast unsalted hash of a secret value is an offline guess oracle for anyone who
// can read a database row or dump. Where a stored digest of a VALUE is needed
// (an integrity check, a dedupe key), store a keyed MAC instead: the key is derived
// from the instance master key and never stored in the database, and each MAC is
// bound to one id (a secret id, a run id) and one purpose. Equal plaintext under
// two ids gives two unrelated MACs, so a reader of the table learns no equality.
const MAC_PREFIX = "hmac-sha256-v1:";
const KEY_PURPOSE = "company-secret-version:v1";

/** Stored in place of a value digest that cannot be verified any more (written by the migration). */
export const LEGACY_UNVERIFIABLE_VALUE_HASH = "legacy-unverifiable";

export type SecretValueMacPurpose = "value" | "fingerprint" | "run-redaction";

export function secretValueMac(purpose: SecretValueMacPurpose, bindingId: string, value: string): string {
  const key = deriveLocalEncryptedInstanceSecret(KEY_PURPOSE);
  return MAC_PREFIX + createHmac("sha256", key).update(`${purpose}\0${bindingId}\0`).update(value, "utf8").digest("hex");
}

/** True only for a stored MAC that recomputes from this value. Old, marker and malformed rows are false. */
export function secretValueMacMatches(
  purpose: SecretValueMacPurpose,
  bindingId: string,
  value: string,
  stored: string | null | undefined,
): boolean {
  if (typeof stored !== "string" || !stored.startsWith(MAC_PREFIX)) return false;
  const left = Buffer.from(secretValueMac(purpose, bindingId, value));
  const right = Buffer.from(stored);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Hashes to store on a company_secret_versions row. Providers mark a managed
 * value write with SECRET_VALUE_MAC_PENDING because they do not know the secret
 * id; the caller does, and binds the MAC here. External-reference rows carry a
 * hash of the reference string (not a secret value) and pass through unchanged.
 */
export function secretVersionHashes(
  prepared: Pick<PreparedSecretVersion, "valueSha256" | "fingerprintSha256">,
  secretId: string,
  value: string | null | undefined,
): { valueSha256: string; fingerprintSha256: string } {
  if (prepared.valueSha256 !== SECRET_VALUE_MAC_PENDING) {
    return { valueSha256: prepared.valueSha256, fingerprintSha256: prepared.fingerprintSha256 ?? prepared.valueSha256 };
  }
  if (typeof value !== "string") throw new Error("Secret version value is required to bind its integrity MAC");
  return {
    valueSha256: secretValueMac("value", secretId, value),
    fingerprintSha256: secretValueMac("fingerprint", secretId, value),
  };
}
