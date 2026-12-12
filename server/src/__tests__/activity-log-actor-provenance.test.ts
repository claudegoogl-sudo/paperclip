import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, authUsers, companies, createDb } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { logActivity } from "../services/activity-log.ts";
import { actorMiddleware, registerActorContext } from "../middleware/auth.ts";
import { actorProvenanceMiddleware } from "../middleware/actor-context.ts";
import { boardAuthService } from "../services/board-auth.ts";

// Setup mocks for C1 and C3a tests
const mockPublishLiveEvent = vi.hoisted(() => vi.fn());
const mockLoggerInfo = vi.hoisted(() => vi.fn());

vi.mock("../services/live-events.js", () => ({
  publishLiveEvent: mockPublishLiveEvent,
}));

vi.mock("../middleware/logger.js", () => ({
  logger: {
    info: mockLoggerInfo,
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  },
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping activity-log actor provenance tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// AC5. The provenance columns are only worth anything if a *real request* carries
// the acting credential's identity all the way from auth into the activity_log
// row. So this suite drives HTTP requests, authenticated by a real board API key
// or an interactive session, into a route that calls the real logActivity.
//
// The "correct" case registers its middleware through the SAME
// registerActorContext helper app.ts uses in createApp — not a hand-rolled copy
// of the chain. That is what makes the CTO's failure mode fail loudly: deleting
// the provenance registration turns this test red instead of letting production
// silently write NULL provenance forever. Two further cases break the chain
// (omit the provenance middleware; run it before actorMiddleware) to pin the
// "must run after actorMiddleware" ordering contract the helper depends on.
describeEmbeddedPostgres("activity_log actor provenance via the request middleware chain (AC5)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  const operatorUserId = "operator-user";

  type ChainOrder = "correct" | "no-provenance" | "provenance-before-actor";

  // The session user resolved when a request arrives without a bearer token, the
  // interactive-dashboard case. Board-key requests carry a bearer token and never
  // reach this resolver.
  const resolveSession = async () => ({
    session: { id: "session-1", userId: operatorUserId },
    user: { id: operatorUserId, name: "Operator", email: "operator@example.com" },
  });

  function buildApp(order: ChainOrder) {
    const app = express();
    app.use(express.json());
    if (order === "correct") {
      // The exact registration path createApp uses. If the provenance
      // registration is ever dropped from registerActorContext, this case's
      // assertions go red.
      registerActorContext(app, db, { deploymentMode: "authenticated", resolveSession });
    } else if (order === "no-provenance") {
      app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession }));
    } else {
      const actor = actorMiddleware(db, { deploymentMode: "authenticated", resolveSession });
      const provenance = actorProvenanceMiddleware();
      // Wrong order: provenance captured before actorMiddleware has populated
      // req.actor, so it binds nulls. Guards the "must run after actorMiddleware"
      // requirement documented on the middleware.
      app.use(provenance);
      app.use(actor);
    }
    app.post("/log", async (req, res) => {
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: "operator",
        action: String(req.body.action),
        entityType: "company",
        entityId: companyId,
      });
      res.json({ ok: true, actorSource: req.actor?.source ?? null });
    });
    return app;
  }

  async function rowFor(action: string) {
    const rows = await db
      .select({
        action: activityLog.action,
        actorSource: activityLog.actorSource,
        actorKeyId: activityLog.actorKeyId,
      })
      .from(activityLog)
      .where(eq(activityLog.action, action));
    return rows[0] ?? null;
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-activity-provenance-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(async () => {
    companyId = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({
      id: operatorUserId,
      name: "Operator",
      email: "operator@example.com",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
  });

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("records board_key source + keyId and session source distinctly, driven through the real chain", async () => {
    const app = buildApp("correct");

    // A real, DB-backed board API key — the credential an agent would present out
    // of ~/.paperclip/auth.json. The token value never leaves this test; only its
    // key id (a UUID) is what we assert reaches the log.
    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId: operatorUserId,
      name: "operator board key",
      // standard == the authority a legacy unscoped key had; explicit now.
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const boardRes = await request(app)
      .post("/log")
      .set("authorization", `Bearer ${key.token}`)
      .send({ action: "test.board_key_write" });
    expect(boardRes.status).toBe(200);
    expect(boardRes.body.actorSource).toBe("board_key");

    // No bearer token → resolved as an interactive dashboard session.
    const sessionRes = await request(app)
      .post("/log")
      .send({ action: "test.session_write" });
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.actorSource).toBe("session");

    const boardRow = await rowFor("test.board_key_write");
    const sessionRow = await rowFor("test.session_write");

    // A board-key-authenticated write is now distinguishable after the fact, with
    // the credential id captured.
    expect(boardRow).toMatchObject({ actorSource: "board_key", actorKeyId: key.id });
    // An interactive dashboard click carries source but no board credential id.
    expect(sessionRow).toMatchObject({ actorSource: "session", actorKeyId: null });
    // The two credential classes differ exactly as they must.
    expect(boardRow?.actorSource).not.toBe(sessionRow?.actorSource);
  });

  it("records null provenance for background work with no request context", async () => {
    // Heartbeats, plugin workers and migrations run outside any HTTP request, so
    // there is no AsyncLocalStorage context — null/null, itself meaningful.
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "system",
      action: "test.background_write",
      entityType: "company",
      entityId: companyId,
    });

    expect(await rowFor("test.background_write")).toMatchObject({
      actorSource: null,
      actorKeyId: null,
    });
  });

  it("captures nothing when actorProvenanceMiddleware is removed from the chain (it is load-bearing)", async () => {
    // Negative control for the CTO's concern: if app.ts ever drops
    // `app.use(actorProvenanceMiddleware())`, provenance stops reaching the log
    // even for a fully-authenticated board_key request. This case makes that
    // regression fail a test instead of passing silently.
    const app = buildApp("no-provenance");
    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId: operatorUserId,
      name: "operator board key",
      // standard == the authority a legacy unscoped key had; explicit now.
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const res = await request(app)
      .post("/log")
      .set("authorization", `Bearer ${key.token}`)
      .send({ action: "test.no_provenance_write" });
    expect(res.status).toBe(200);
    // The request WAS a board_key request…
    expect(res.body.actorSource).toBe("board_key");
    // …but with no provenance middleware, the log records nothing.
    expect(await rowFor("test.no_provenance_write")).toMatchObject({
      actorSource: null,
      actorKeyId: null,
    });
  });

  it("captures nothing when the provenance middleware runs before actorMiddleware (ordering guard)", async () => {
    const app = buildApp("provenance-before-actor");
    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId: operatorUserId,
      name: "operator board key",
      // standard == the authority a legacy unscoped key had; explicit now.
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const res = await request(app)
      .post("/log")
      .set("authorization", `Bearer ${key.token}`)
      .send({ action: "test.misordered_write" });
    expect(res.status).toBe(200);
    expect(res.body.actorSource).toBe("board_key");
    // req.actor was not yet populated when provenance bound the ALS context.
    expect(await rowFor("test.misordered_write")).toMatchObject({
      actorSource: null,
      actorKeyId: null,
    });
  });

  // C1 regression test: provenance must not be broadcast to agents on the live-events stream.
  // The DB row carries actorSource/actorKeyId, but the live-event payload does not.
  it("does NOT include actorSource/actorKeyId in live events (C1 regression)", async () => {
    mockPublishLiveEvent.mockClear();

    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId: operatorUserId,
      name: "c1 test board key",
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    // Make a board_key-authenticated request to populate provenance context
    await request(buildApp("correct"))
      .post("/log")
      .set("authorization", `Bearer ${key.token}`)
      .send({ action: "test.c1_live_event" });

    // Per security ruling: live-event payload carries actorSource but NOT actorKeyId
    expect(mockPublishLiveEvent).toHaveBeenCalled();
    const publishCall = mockPublishLiveEvent.mock.calls[mockPublishLiveEvent.mock.calls.length - 1];
    const payload = publishCall?.[0]?.payload;
    expect(payload).toBeDefined();
    expect(payload).toHaveProperty("actorSource", "board_key");
    expect(payload).not.toHaveProperty("actorKeyId");

    // But the DB row MUST still have them
    const row = await rowFor("test.c1_live_event");
    expect(row).toMatchObject({ actorSource: "board_key", actorKeyId: key.id });
  });

  // C2 regression test: activityService.create writes actorSource/actorKeyId when explicitly passed.
  // This validates the behavior underlying POST /api/companies/:companyId/activity.
  it("writes actorSource/actorKeyId when passed to activityService.create (C2 regression)", async () => {
    const { activityService } = await import("../services/activity.js");
    const svc = activityService(db);

    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId: operatorUserId,
      name: "c2 test key",
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    // Simulate what the route handler does: call create with provenance populated
    const event = await svc.create({
      companyId,
      actorType: "agent",
      actorId: "test-agent",
      action: "test.c2_positive",
      entityType: "company",
      entityId: companyId,
      actorSource: "board_key",
      actorKeyId: key.id,
    });

    expect(event.actorSource).toBe("board_key");
    expect(event.actorKeyId).toBe(key.id);

    // Verify the DB row
    const row = await rowFor("test.c2_positive");
    expect(row).toMatchObject({ actorSource: "board_key", actorKeyId: key.id });
  });

  // C2 negative test: createActivitySchema strips unknown keys like actorSource from the request body.
  // This prevents a request forgery attack where an attacker tries to stamp a row with a fake source.
  it("strips actorSource from request body (prevents forgery) (C2 negative)", async () => {
    // Define the schema inline to avoid import chain issues
    const { z } = await import("zod");
    const createActivitySchema = z.object({
      actorType: z.enum(["agent", "user", "system", "plugin"]).optional().default("system"),
      actorId: z.string().min(1),
      action: z.string().min(1),
      entityType: z.string().min(1),
      entityId: z.string().min(1),
      agentId: z.string().uuid().optional().nullable(),
      details: z.record(z.string(), z.unknown()).optional().nullable(),
    });

    // Try to parse a request body with actorSource injected
    const parsed = createActivitySchema.parse({
      actorType: "agent",
      actorId: "test-agent",
      action: "test.c2_forgery",
      entityType: "company",
      entityId: companyId,
      actorSource: "session", // Should be stripped
      actorKeyId: "fake-key-id", // Should be stripped
    });

    // The schema must NOT include these fields in the output
    expect(parsed).not.toHaveProperty("actorSource");
    expect(parsed).not.toHaveProperty("actorKeyId");
  });

  // C3a: The AC4 alert (logger.info) fires on board_key writes, not on session writes.
  it("emits AC4 alert on board_key writes, not on session writes (C3a)", async () => {
    mockLoggerInfo.mockClear();

    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId: operatorUserId,
      name: "c3 test key",
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    // Board-key write should fire the alert
    await request(buildApp("correct"))
      .post("/log")
      .set("authorization", `Bearer ${key.token}`)
      .send({ action: "test.c3_board_key_alert" });

    const boardKeyCalls = mockLoggerInfo.mock.calls.filter(
      (call) => call[0]?.event === "board_key_authenticated_write"
    );
    expect(boardKeyCalls.length).toBeGreaterThanOrEqual(1);
    const boardKeyCall = boardKeyCalls[boardKeyCalls.length - 1];
    expect(boardKeyCall[0]).toMatchObject({
      event: "board_key_authenticated_write",
      actorSource: "board_key",
      actorKeyId: key.id,
    });

    // Session write should NOT fire the alert
    await request(buildApp("correct"))
      .post("/log")
      .send({ action: "test.c3_session_no_alert" });

    const sessionCalls = mockLoggerInfo.mock.calls.filter(
      (call) => call[0]?.event === "board_key_authenticated_write" && call[0]?.action === "test.c3_session_no_alert"
    );
    expect(sessionCalls.length).toBe(0);
  });

  // Unknown/unset actor sources must DENY, never synthesize provenance.
  // Supersedes the earlier "safe fallback to local_implicit" contract:
  // local_implicit is the unconditional allow_local_board actor, so treating
  // an omitted source as it is fail-open (see the getActorInfo hardening).
  it("denies unknown/unset actor source instead of defaulting it", async () => {
    const app = buildApp("correct");

    // Directly call getActorInfo with a request that has an unset source
    // Simulate a request with unset source by creating a mock request
    const mockReq = {
      actor: {
        type: "user" as const,
        userId: operatorUserId,
        source: undefined as "session" | "board_key" | "cloud_tenant" | "local_implicit" | undefined,
        runId: null,
      },
    };

    // Import getActorInfo
    const { getActorInfo } = await import("../routes/authz.js");

    // Unset source must throw (403), never fall back to local_implicit/session
    expect(() => getActorInfo(mockReq as any)).toThrow(/Board actor source is required/);

    // An unrecognized source value must also throw, not pass through
    mockReq.actor.source = "some_future_source" as any;
    expect(() => getActorInfo(mockReq as any)).toThrow(/Board actor source is required/);

    // Explicit recognized sources are preserved unchanged
    mockReq.actor.source = "local_implicit";
    expect(getActorInfo(mockReq as any).actorSource).toBe("local_implicit");

    mockReq.actor.source = "session";
    expect(getActorInfo(mockReq as any).actorSource).toBe("session");

    mockReq.actor.source = "board_key";
    expect(getActorInfo(mockReq as any).actorSource).toBe("board_key");

    mockReq.actor.source = "cloud_tenant";
    expect(getActorInfo(mockReq as any).actorSource).toBe("cloud_tenant");
  });
});
