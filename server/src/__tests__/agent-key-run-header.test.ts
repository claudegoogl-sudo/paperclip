import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  type Db,
} from "@paperclipai/db";
import type { AgentApiKeyScope } from "@paperclipai/shared";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { registerActorContext } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { logger } from "../middleware/logger.js";
import { assertCompanyAccess } from "../routes/authz.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// An agent API key carries no signed run id. The actor middleware only accepts
// an X-Paperclip-Run-Id that names a run of the key's agent in the key's
// company. A real database is used: the lookup conditions are the point.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const userId = "user-run-header";
const methods = ["get", "post", "patch", "delete"] as const;

describeEmbeddedPostgres("run header of agent API key requests", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let peerAgentId: string;
  let foreignAgentId: string;
  let routeHits = 0;

  const originalSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;

  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "run-header-secret";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-key-run-header-");
    db = createDb(tempDb.connectionString);

    await db.insert(authUsers).values({
      id: userId,
      name: "Run Header User",
      email: "run-header@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const [company, otherCompany] = await db
      .insert(companies)
      .values([
        { name: "Run Header Co", issuePrefix: "RHA" },
        { name: "Other Co", issuePrefix: "RHB" },
      ])
      .returning();
    companyId = company!.id;
    otherCompanyId = otherCompany!.id;
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      membershipRole: "member",
      status: "active",
    });
    const [agent, peer, foreign] = await db
      .insert(agents)
      .values([
        { companyId, name: "key-owner", adapterType: "process", status: "idle" },
        { companyId, name: "peer", adapterType: "process", status: "idle" },
        { companyId: otherCompanyId, name: "foreign", adapterType: "process", status: "idle" },
      ])
      .returning();
    agentId = agent!.id;
    peerAgentId = peer!.id;
    foreignAgentId = foreign!.id;
  }, 60_000);

  afterAll(async () => {
    if (originalSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = originalSecret;
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    routeHits = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createApp(deploymentMode: "authenticated" | "local_trusted" = "authenticated") {
    const app = express();
    app.use(express.json());
    registerActorContext(app, db, {
      deploymentMode,
      // Independent of the process tree the test runs in.
      localAgentProcessBoundary: { grantsImplicitBoard: async () => true } as never,
      resolveSession: async (req) => {
        const uid = req.header("x-test-user-id");
        if (!uid) return null;
        return { session: { id: `sess-${uid}`, userId: uid }, user: { id: uid, name: uid, email: null } };
      },
    });
    app.all("/api/probe", (req, res) => {
      routeHits += 1;
      if (req.actor.type === "agent") assertCompanyAccess(req, companyId);
      res.json({ type: req.actor.type, source: req.actor.source, runId: req.actor.runId ?? null });
    });
    app.all("/api/issues/:issueId", (req, res) => {
      routeHits += 1;
      res.json({ runId: req.actor.runId ?? null });
    });
    app.use(errorHandler);
    return app;
  }

  async function createKey(scopeConfig: AgentApiKeyScope = { kind: "standard" }) {
    const token = `pcp_test_${randomUUID()}`;
    const [key] = await db
      .insert(agentApiKeys)
      .values({
        agentId,
        companyId,
        name: "run-header-key",
        keyHash: createHash("sha256").update(token).digest("hex"),
        responsibleUserId: userId,
        scopeConfig,
      })
      .returning();
    return { id: key!.id, token };
  }

  async function createRun(
    owner: { companyId: string; agentId: string },
    status = "running",
  ) {
    const [run] = await db
      .insert(heartbeatRuns)
      .values({ ...owner, invocationSource: "assignment", status })
      .returning();
    return run!.id;
  }

  it.each([
    ["a run of another agent", () => createRun({ companyId, agentId: peerAgentId })],
    ["a run of another company", () => createRun({ companyId: otherCompanyId, agentId: foreignAgentId })],
    // Isolates the company condition: same agent id, other company.
    ["a run row of this agent in another company", () => createRun({ companyId: otherCompanyId, agentId })],
    ["an unknown run id", async () => randomUUID()],
    ["a value that is not a UUID", async () => "not-a-run-id"],
  ])("refuses %s for every method before any route runs", async (_label, runIdFor) => {
    const key = await createKey();
    const runId = await runIdFor();
    const warn = vi.spyOn(logger, "warn");
    const app = createApp();

    for (const method of methods) {
      warn.mockClear();
      const res = await request(app)[method]("/api/probe?q=1")
        .set("Authorization", `Bearer ${key.token}`)
        .set("X-Paperclip-Run-Id", runId);

      expect(res.status, `${method} ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body.code).toBe("agent_key_run_id_invalid");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toEqual({
        agentId,
        keyId: key.id,
        method: method.toUpperCase(),
        path: "/api/probe",
      });
    }
    expect(routeHits).toBe(0);
  });

  it.each(["running", "queued", "succeeded", "failed", "cancelled"])(
    "keeps the agent's own run id (status %s)",
    async (status) => {
      const key = await createKey();
      const runId = await createRun({ companyId, agentId }, status);

      const res = await request(createApp())
        .post("/api/probe")
        .set("Authorization", `Bearer ${key.token}`)
        .set("X-Paperclip-Run-Id", runId);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ type: "agent", source: "agent_key", runId });
    },
  );

  it.each([undefined, ""])("accepts a request without a run id (header %j)", async (header) => {
    const key = await createKey();
    const req = request(createApp()).post("/api/probe").set("Authorization", `Bearer ${key.token}`);
    if (header !== undefined) req.set("X-Paperclip-Run-Id", header);

    const res = await req;

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ type: "agent", source: "agent_key", runId: null });
  });

  it("drops the header of a notify_only key instead of refusing it", async () => {
    const issueId = randomUUID();
    const key = await createKey({ kind: "notify_only", issueIds: [issueId] });

    for (const runId of [await createRun({ companyId, agentId: peerAgentId }), "not-a-run-id"]) {
      const res = await request(createApp())
        .get(`/api/issues/${issueId}`)
        .set("Authorization", `Bearer ${key.token}`)
        .set("X-Paperclip-Run-Id", runId);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ runId: null });
    }
  });

  it("leaves agent run JWT requests as they were", async () => {
    const runId = await createRun({ companyId, agentId });
    const token = createLocalAgentJwt(agentId, companyId, "codex_local", runId, userId);
    const app = createApp();

    const own = await request(app)
      .post("/api/probe")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Paperclip-Run-Id", runId);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body).toEqual({ type: "agent", source: "agent_jwt", runId });

    const other = await request(app)
      .post("/api/probe")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Paperclip-Run-Id", randomUUID());
    expect(other.status).toBe(422);
  });

  it.each([
    ["session", "authenticated", { "x-test-user-id": userId }],
    ["local_implicit", "local_trusted", {}],
  ] as const)("leaves the %s board actor as it was", async (source, deploymentMode, headers) => {
    const runId = randomUUID();

    const res = await request(createApp(deploymentMode))
      .post("/api/probe")
      .set(headers)
      .set("X-Paperclip-Run-Id", runId);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ type: "board", source, runId });
  });
});
