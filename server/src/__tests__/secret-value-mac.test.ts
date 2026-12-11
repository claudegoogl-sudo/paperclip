import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  companySecretProposals,
  companySecretVersions,
  companySecrets,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { awsSecretsManagerProvider, createAwsSecretsManagerProvider } from "../secrets/aws-secrets-manager-provider.js";
import { secretService } from "../services/secrets.js";
import { LEGACY_UNVERIFIABLE_VALUE_HASH, secretValueMac, secretValueMacMatches } from "../services/secret-value-mac.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping secret value MAC tests: ${support.reason ?? "unsupported environment"}`);

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
// Synthetic values only.
const PLAINTEXT = "fixture-synthetic-secret-value-0001";
const ROTATED = "fixture-synthetic-secret-value-0002";
const MAC_RE = /^hmac-sha256-v1:[0-9a-f]{64}$/;

(support.supported ? describe : describe.skip)("secret value digests are keyed MACs, not sha256(value)", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const keyDir = path.join(os.tmpdir(), `paperclip-secret-mac-${randomUUID()}`);

  beforeAll(async () => {
    mkdirSync(keyDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(keyDir, "master.key");
    const started = await startEmbeddedPostgresTestDatabase("secret-value-mac");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.execute(sql`SET client_min_messages = warning; TRUNCATE companies CASCADE`);
  });

  afterAll(async () => {
    await stopDb?.();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    rmSync(keyDir, { recursive: true, force: true });
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Mac fixture", issuePrefix: `M${companyId.slice(0, 7)}`.toUpperCase(), status: "active" });
    return companyId;
  }

  async function versionRows(secretId: string) {
    return db.select().from(companySecretVersions).where(eq(companySecretVersions.secretId, secretId));
  }

  /** No column of any version row may hold sha256 of any of the given values. */
  function expectNoUnsaltedDigest(rows: unknown[], ...values: string[]) {
    const dump = JSON.stringify(rows);
    for (const value of values) {
      expect(dump).not.toContain(value);
      expect(dump).not.toContain(sha256(value));
    }
  }

  it("local_encrypted create and rotate store MACs bound to the secret id (AC1, AC2)", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const first = await svc.create(companyId, { name: "mac-a", key: "mac-a", provider: "local_encrypted", value: PLAINTEXT });
    const second = await svc.create(companyId, { name: "mac-b", key: "mac-b", provider: "local_encrypted", value: PLAINTEXT });
    await svc.rotate(first.id, { value: ROTATED });

    const rowsA = await versionRows(first.id);
    const rowsB = await versionRows(second.id);
    expect(rowsA).toHaveLength(2);
    expectNoUnsaltedDigest([...rowsA, ...rowsB], PLAINTEXT, ROTATED);
    for (const row of [...rowsA, ...rowsB]) {
      expect(row.valueSha256).toMatch(MAC_RE);
      expect(row.fingerprintSha256).toMatch(MAC_RE);
      expect(row.fingerprintSha256).not.toBe(row.valueSha256);
    }
    const v1A = rowsA.find((row) => row.version === 1)!;
    const v2A = rowsA.find((row) => row.version === 2)!;
    // Same plaintext in two secrets: unrelated MACs. Same secret re-verified: match.
    expect(v1A.valueSha256).not.toBe(rowsB[0]!.valueSha256);
    expect(secretValueMacMatches("value", first.id, PLAINTEXT, v1A.valueSha256)).toBe(true);
    expect(secretValueMacMatches("value", first.id, ROTATED, v2A.valueSha256)).toBe(true);
    expect(secretValueMacMatches("value", first.id, ROTATED, v1A.valueSha256)).toBe(false);
    expect(secretValueMacMatches("value", second.id, PLAINTEXT, v1A.valueSha256)).toBe(false);
    expect(secretValueMacMatches("value", first.id, PLAINTEXT, sha256(PLAINTEXT))).toBe(false);
    expect(secretValueMacMatches("value", first.id, PLAINTEXT, LEGACY_UNVERIFIABLE_VALUE_HASH)).toBe(false);
  });

  it("AWS managed create, rotate and external-reference value write store MACs (AC1, AC2)", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const vault = await svc.createProviderConfig(companyId, {
      provider: "aws_secrets_manager",
      displayName: "AWS production",
      config: { region: "us-east-1", namespace: "prod-use1" },
    });
    const fake = createAwsSecretsManagerProvider({
      gateway: {
        async createSecret(input) { return { ARN: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${input.Name}`, VersionId: "aws-v1" }; },
        async putSecretValue(input) { return { ARN: String(input.SecretId), VersionId: "aws-v2" }; },
        async getSecretValue() { return { SecretString: "unused", VersionId: "aws-v0" }; },
        async deleteSecret() { return {}; },
      },
    });
    vi.spyOn(awsSecretsManagerProvider, "createSecret").mockImplementation((input) => fake.createSecret(input));
    vi.spyOn(awsSecretsManagerProvider, "createVersion").mockImplementation((input) => fake.createVersion(input));
    vi.spyOn(awsSecretsManagerProvider, "updateExternalSecretValue").mockImplementation((input) => fake.updateExternalSecretValue!(input));

    const managed = await svc.create(companyId, { name: "aws-managed", key: "aws-managed", provider: "aws_secrets_manager", providerConfigId: vault.id, value: PLAINTEXT });
    const managedTwin = await svc.create(companyId, { name: "aws-managed-twin", key: "aws-managed-twin", provider: "aws_secrets_manager", providerConfigId: vault.id, value: PLAINTEXT });
    await svc.rotate(managed.id, { value: ROTATED });
    const external = await svc.create(companyId, {
      name: "aws-external", key: "aws-external", provider: "aws_secrets_manager", providerConfigId: vault.id,
      managedMode: "external_reference", externalRef: "arn:aws:secretsmanager:us-east-1:123456789012:secret:shared/neon-admin",
    });
    const externalBefore = (await versionRows(external.id))[0]!;
    await svc.rotate(external.id, { value: ROTATED });

    const managedRows = await versionRows(managed.id);
    const twinRows = await versionRows(managedTwin.id);
    const externalRows = await versionRows(external.id);
    expect(managedRows).toHaveLength(2);
    expect(externalRows).toHaveLength(2);
    expectNoUnsaltedDigest([...managedRows, ...twinRows, ...externalRows], PLAINTEXT, ROTATED);
    for (const row of [...managedRows, ...twinRows, ...externalRows.filter((r) => r.version === 2)]) {
      expect(row.valueSha256).toMatch(MAC_RE);
      expect(row.fingerprintSha256).toMatch(MAC_RE);
    }
    expect(managedRows.find((r) => r.version === 1)!.valueSha256).not.toBe(twinRows[0]!.valueSha256);
    expect(secretValueMacMatches("value", managed.id, PLAINTEXT, managedRows.find((r) => r.version === 1)!.valueSha256)).toBe(true);
    // A plain reference row still hashes the reference string, which is not a secret value.
    expect(externalBefore.valueSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the migration removes every old digest, keeps reference hashes, and a second run changes nothing (AC6)", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", role: "engineer", adapterType: "codex_local", adapterConfig: {}, permissions: {}, status: "idle" });
    const runId = randomUUID();
    const oldDigest = sha256(PLAINTEXT);
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", startedAt: new Date(),
      contextSnapshot: {
        keep: "me",
        paperclipSecretRedactions: [
          { fingerprintSha256: oldDigest, material: { enc: "one" } },
          { material: { enc: "two" } },
          { valueMac: "hmac-sha256-v1:" + "a".repeat(64), material: { enc: "three" } },
        ],
      },
    });
    const noRegistryRun = randomUUID();
    await db.insert(heartbeatRuns).values({ id: noRegistryRun, companyId, agentId, status: "running", startedAt: new Date(), contextSnapshot: { keep: "me" } });

    const mk = async (key: string, material: Record<string, unknown>, hash: string) => {
      const [secret] = await db.insert(companySecrets).values({ companyId, key, name: key }).returning();
      await db.insert(companySecretVersions).values({ secretId: secret!.id, version: 1, material, valueSha256: hash, fingerprintSha256: hash });
      return secret!.id;
    };
    const localId = await mk("local", { scheme: "local_encrypted_v1", iv: "x" }, oldDigest);
    const awsManagedId = await mk("aws-managed", { scheme: "aws_secrets_manager_v1", source: "managed", secretId: "s" }, oldDigest);
    const awsWrittenId = await mk("aws-written", { scheme: "aws_secrets_manager_v1", source: "external_reference", lastWrittenVersionId: "v2" }, oldDigest);
    const refHash = sha256("aws_secrets_manager:arn:ref:");
    const awsRefId = await mk("aws-ref", { scheme: "aws_secrets_manager_v1", source: "external_reference", versionId: null }, refHash);
    const stubRefId = await mk("stub-ref", { scheme: "external_reference_v1", provider: "vault" }, refHash);
    const macId = await mk("already-mac", { scheme: "local_encrypted_v1" }, "hmac-sha256-v1:" + "b".repeat(64));

    const proposalId = randomUUID();
    await db.insert(companySecretProposals).values({
      id: proposalId, companyId, kind: "secret", proposedName: "a/b", proposedKey: "b", justification: "fixture",
      valueCiphertext: { enc: "x" }, valueFingerprintSha256: oldDigest, valueLength: 5, proposedByAgentId: agentId,
      originRunId: runId, expiresAt: new Date(Date.now() + 3_600_000),
    });
    await db.insert(activityLog).values([
      { companyId, actorType: "agent", actorId: agentId, action: "secret.proposal.created", entityType: "company_secret_proposal", entityId: proposalId, details: { kind: "secret", valueFingerprintSha256: oldDigest } },
      { companyId, actorType: "agent", actorId: agentId, action: "other.action", entityType: "x", entityId: "1", details: { valueFingerprintSha256: "untouched" } },
    ]);

    const migration = await readFile(new URL("../../../packages/db/src/migrations/0476_strip_secret_value_digests.sql", import.meta.url), "utf8");
    const run = async () => {
      for (const statement of migration.split("--> statement-breakpoint").map((value) => value.trim()).filter(Boolean)) await db.execute(sql.raw(statement));
    };
    const snapshot = async () => JSON.stringify({
      versions: await db.select().from(companySecretVersions).orderBy(companySecretVersions.secretId),
      runs: await db.select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).orderBy(heartbeatRuns.id),
      proposals: await db.select().from(companySecretProposals),
      activity: await db.select().from(activityLog).orderBy(activityLog.action),
    });

    await run();
    const after = await snapshot();
    expect(after).not.toContain(oldDigest);
    const hashOf = async (id: string) => (await versionRows(id))[0]!;
    for (const id of [localId, awsManagedId, awsWrittenId]) {
      const row = await hashOf(id);
      expect(row.valueSha256).toBe(LEGACY_UNVERIFIABLE_VALUE_HASH);
      expect(row.fingerprintSha256).toBe(LEGACY_UNVERIFIABLE_VALUE_HASH);
      expect(secretValueMacMatches("value", id, PLAINTEXT, row.valueSha256)).toBe(false);
    }
    for (const id of [awsRefId, stubRefId]) expect((await hashOf(id)).valueSha256).toBe(refHash);
    expect((await hashOf(macId)).valueSha256).toBe("hmac-sha256-v1:" + "b".repeat(64));

    const [migratedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(migratedRun!.contextSnapshot).toEqual({
      keep: "me",
      paperclipSecretRedactions: [
        { material: { enc: "one" } },
        { material: { enc: "two" } },
        { valueMac: "hmac-sha256-v1:" + "a".repeat(64), material: { enc: "three" } },
      ],
    });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, noRegistryRun)))[0]!.contextSnapshot).toEqual({ keep: "me" });
    expect((await db.select().from(companySecretProposals))[0]!.valueFingerprintSha256).toBeNull();
    const logs = await db.select().from(activityLog);
    expect(logs.find((row) => row.action === "secret.proposal.created")!.details).toEqual({ kind: "secret" });
    expect(logs.find((row) => row.action === "other.action")!.details).toEqual({ valueFingerprintSha256: "untouched" });

    await run();
    expect(await snapshot()).toBe(after);
  });
});
