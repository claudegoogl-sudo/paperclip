import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companySecrets, companySecretVersions, createDb } from "@paperclipai/db";
import type { SandboxEnvironmentConfig } from "@paperclipai/shared";
const resolve = vi.hoisted(() => vi.fn());
vi.mock("../services/secrets.js", () => ({ secretService: () => ({ resolveSecretValueForSandboxCleanup: resolve }) }));
import { historicalProviderCredentials } from "../services/historical-provider-credentials.js";
import { LEGACY_UNVERIFIABLE_VALUE_HASH, secretValueMac } from "../services/secret-value-mac.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const value = "fixture-original-provider-key";
const unsaltedHash = createHash("sha256").update(value).digest("hex");
const keyDir = mkdtempSync(path.join(os.tmpdir(), "historical-credentials-key-"));
const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(keyDir, "master.key");
const schema = { properties: { apiKey: { type: "string", format: "secret-ref" } } };
const context = { issueId: null, heartbeatRunId: null };
const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping provider credential database tests: ${support.reason}`);
(support.supported ? describe : describe.skip)("historical provider credential identity", () => {
  let db: ReturnType<typeof createDb>, database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("historical-credentials-"); db = createDb(database.connectionString); }, 60_000);
  afterEach(async () => { resolve.mockReset(); await db.execute(sql`SET client_min_messages = warning; TRUNCATE companies CASCADE`); });
  afterAll(async () => {
    await db?.$client.end(); await database?.cleanup(); rmSync(keyDir, { recursive: true, force: true });
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE; else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
  });
  async function seed(hashFor: (secretId: string) => string = id => secretValueMac("value", id, value)) {
    const companyId = randomUUID(); await db.insert(companies).values({ id: companyId, name: "Credential fixture", issuePrefix: `T${companyId.slice(0, 6)}` });
    const [secret] = await db.insert(companySecrets).values({ companyId, key: "provider-key", name: "Provider key" }).returning();
    const hash = hashFor(secret!.id);
    await db.insert(companySecretVersions).values({ secretId: secret!.id, version: 1, material: {}, valueSha256: hash, fingerprintSha256: hash });
    resolve.mockResolvedValue(value); return { companyId, secret: secret! };
  }
  const inspect = (companyId: string, apiKey: unknown, manifest = schema) => historicalProviderCredentials(db, companyId,
    { provider: "daytona", apiKey, reuseLease: false } as SandboxEnvironmentConfig, manifest, context);
  it("uses exact recorded literal credentials without resolving another account", async () => {
    const f = await seed(); expect(await inspect(f.companyId, value)).toMatchObject({ apiKey: value }); expect(resolve).not.toHaveBeenCalled();
  });
  it("defers missing credentials instead of relying on an ambient account", async () => {
    const f = await seed(); expect(await inspect(f.companyId, undefined)).toBeUndefined(); expect(resolve).not.toHaveBeenCalled();
  });
  it.each([false, true])("pins and checks an unrotated initial secret version (binding %s)", async binding => {
    const f = await seed(); expect(await inspect(f.companyId, binding ? { type: "secret_ref", secretId: f.secret.id, version: "latest" } : f.secret.id)).toMatchObject({ apiKey: value });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(f.companyId, f.secret.id, 1, { ...context, configPath: "apiKey" });
  });
  it.each(["rotated", "rolled_back", "foreign", "revoked", "deleted", "unknown_manifest", "different_pin"])("defers uncertain credential identity: %s", async mode => {
    const f = await seed(); let companyId = f.companyId;
    if (["rotated", "rolled_back"].includes(mode)) {
      const hash = secretValueMac("value", f.secret.id, value);
      await db.insert(companySecretVersions).values({ secretId: f.secret.id, version: 2, material: {}, valueSha256: hash, fingerprintSha256: hash });
      if (mode === "rotated") await db.update(companySecrets).set({ latestVersion: 2 }).where(eq(companySecrets.id, f.secret.id));
    }
    if (mode === "foreign") companyId = randomUUID();
    if (mode === "revoked") await db.update(companySecretVersions).set({ revokedAt: new Date() });
    if (mode === "deleted") await db.update(companySecrets).set({ status: "deleted" });
    const key = mode === "different_pin" ? { type: "secret_ref", secretId: f.secret.id, version: 2 } : f.secret.id;
    expect(await inspect(companyId, key, mode === "unknown_manifest" ? {} as typeof schema : schema)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });
  it.each([false, true])("verifies the MAC for an upper-case ref (binding %s)", async binding => {
    const f = await seed(); const upper = f.secret.id.toUpperCase(); expect(upper).not.toBe(f.secret.id);
    expect(await inspect(f.companyId, binding ? { type: "secret_ref", secretId: upper, version: "latest" } : upper)).toMatchObject({ apiKey: value });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(f.companyId, f.secret.id, 1, { ...context, configPath: "apiKey" });
  });
  it("rejects externally mutable secret material whose current bytes changed accounts", async () => {
    const f = await seed(); resolve.mockResolvedValue("fixture-replacement-account-key");
    expect(await inspect(f.companyId, f.secret.id)).toBeUndefined();
  });
  it("fails closed on a legacy-marker row and on an old unsalted sha256 row, even when the value is unchanged", async () => {
    for (const stored of [LEGACY_UNVERIFIABLE_VALUE_HASH, unsaltedHash]) {
      const f = await seed(() => stored);
      expect(await inspect(f.companyId, f.secret.id)).toBeUndefined();
      expect(resolve).toHaveBeenCalledTimes(1); resolve.mockReset();
    }
  });
  it("binds the MAC to the secret id: a MAC copied from another secret does not verify", async () => {
    const other = secretValueMac("value", randomUUID(), value);
    const f = await seed(() => other); expect(await inspect(f.companyId, f.secret.id)).toBeUndefined();
  });
  it("stores no unsalted sha256 of the value in a MAC row", async () => {
    const f = await seed(); const [row] = await db.select().from(companySecretVersions).where(eq(companySecretVersions.secretId, f.secret.id));
    expect(row!.valueSha256).toMatch(/^hmac-sha256-v1:[0-9a-f]{64}$/); expect(JSON.stringify(row)).not.toContain(unsaltedHash);
  });
  it("propagates credential read errors instead of calling them resource deletion", async () => {
    const f = await seed(); resolve.mockRejectedValue(new Error("credential backend unavailable"));
    await expect(inspect(f.companyId, f.secret.id)).rejects.toThrow("credential backend unavailable");
  });
});
