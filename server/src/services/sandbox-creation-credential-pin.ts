import { createHmac, timingSafeEqual } from "node:crypto";
import { deriveLocalEncryptedInstanceSecret } from "../secrets/local-encrypted-provider.js";

// Sandbox creation pins the credentials it resolved so a recovery pass can tell
// whether a rotated credential would now inspect a different provider account.
// A fast unsalted hash of a credential is an offline guess oracle, so the pin is
// a keyed MAC: the key is derived from the instance master key (never stored in
// the database), and each MAC is bound to its operation id and config path.
// A secret version id would not do: the resolved config carries values, not
// version ids, and a re-resolve must prove the VALUE is unchanged.
export const CREATION_CREDENTIAL_PINS_KEY = "creationCredentialMacs";
// Pre-MAC rows stored sha256(secret) here. Never written again; stripped by
// migration 0475 and refused (fail closed) if one is still read.
export const LEGACY_CREATION_CREDENTIAL_HASHES_KEY = "creationCredentialHashes";
export const LEGACY_CREATION_CREDENTIAL_PIN_MARKER = "creationCredentialPinLegacy";
const MAC_PREFIX = "hmac-sha256-v1:";
const KEY_PURPOSE = "sandbox-creation-credential-pin:v1";

const PIN_METADATA_KEYS = [
  CREATION_CREDENTIAL_PINS_KEY,
  LEGACY_CREATION_CREDENTIAL_HASHES_KEY,
  LEGACY_CREATION_CREDENTIAL_PIN_MARKER,
] as const;

export function creationCredentialMac(operationId: string, path: string, resolvedValue: string): string {
  const key = deriveLocalEncryptedInstanceSecret(KEY_PURPOSE);
  return MAC_PREFIX + createHmac("sha256", key).update(`${operationId}\0${path}\0`).update(resolvedValue, "utf8").digest("hex");
}

/** Metadata that is safe to copy into a lease row or to hand to a provider worker. */
export function stripCreationCredentialPins<T extends Record<string, unknown>>(metadata: T): T {
  const copy: Record<string, unknown> = { ...metadata };
  for (const key of PIN_METADATA_KEYS) delete copy[key];
  return copy as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * True when every pinned credential still resolves to the value that was pinned.
 * Rows written before the MAC format (old sha256 pins, or the marker migration
 * 0475 leaves behind) cannot be verified and fail closed, like a mismatch.
 */
export function creationCredentialPinsMatch(
  operation: { id: string; metadata: Record<string, unknown> },
  readResolved: (path: string) => unknown,
): boolean {
  const metadata = operation.metadata;
  if (metadata[LEGACY_CREATION_CREDENTIAL_PIN_MARKER] === true) return false;
  const legacy = metadata[LEGACY_CREATION_CREDENTIAL_HASHES_KEY];
  if (legacy !== undefined && (!isRecord(legacy) || Object.keys(legacy).length > 0)) return false;
  const pins = metadata[CREATION_CREDENTIAL_PINS_KEY];
  if (pins === undefined) return true;
  if (!isRecord(pins)) return false;
  for (const [path, expected] of Object.entries(pins)) {
    const actual = readResolved(path);
    if (typeof actual !== "string" || typeof expected !== "string") return false;
    const left = Buffer.from(creationCredentialMac(operation.id, path, actual));
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) return false;
  }
  return true;
}
