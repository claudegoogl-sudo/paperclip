import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys,
  agentConfigRevisions,
  agents,
  authUsers,
  companyMemberships,
  goals,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { agentRoutes } from "../routes/agents.js";
import { onboardingSeedRoutes } from "../routes/onboarding-seed.js";
import { errorHandler } from "../middleware/index.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

const PROFILE_FIELDS = ["name", "role", "title", "capabilities"] as const;
type ProfileField = (typeof PROFILE_FIELDS)[number];

const NEEDS_APPROVAL = { reason: "deny_missing_consent" };
const SAVED = { name: "Builder", role: "engineer", title: "Software Engineer", capabilities: "Builds features" };
const REQUESTED = { name: "Builder Two", role: "cto", title: "Technical Lead", capabilities: "Sets direction" };
const PICKED = {
  name: agents.name,
  role: agents.role,
  title: agents.title,
  capabilities: agents.capabilities,
  icon: agents.icon,
  permissions: agents.permissions,
};

// Set AGENT_GUARD_TRACE=1 to print the status and the stored values of a case.
function trace(label: string, entry: Record<string, unknown>) {
  if (process.env.AGENT_GUARD_TRACE) process.stdout.write(`TRACE ${JSON.stringify({ case: label, ...entry })}\n`);
}

describeEmbeddedPostgres("agent update route authorization", () => {
  const ctx = useEmbeddedPostgres("agent-update-authorization");
  let agentApp: express.Express;

  beforeAll(() => {
    agentApp = express();
    agentApp.use(express.json());
    agentApp.use(actorMiddleware(ctx.db, { deploymentMode: "authenticated" }));
    agentApp.use("/api", agentRoutes(ctx.db));
    agentApp.use("/api", onboardingSeedRoutes(ctx.db));
    agentApp.use(errorHandler);
  });

  afterAll(() => {
    agentApp = undefined as never;
  });

  /**
   * A company with one agent that has an API key and a run. The `http` adapter
   * keeps its revisions free of instructions and host command settings, which
   * the rollback route refuses for their own reasons.
   */
  async function seed(options: { role?: string; grant?: "agents:configure" | "agents:suggest-changes" } = {}) {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Update rules");
    const agentId = randomUUID();
    const runId = randomUUID();
    const token = randomUUID();
    await ctx.db.insert(authUsers).values({
      id: company.userId, name: "Owner", email: `${company.userId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await ctx.db.insert(agents).values({
      id: agentId,
      companyId: company.companyId,
      ...SAVED,
      role: options.role ?? SAVED.role,
      status: "idle",
      adapterType: "http",
      adapterConfig: { url: "http://127.0.0.1:9/hook" },
      runtimeConfig: {},
      permissions: {},
    });
    await ctx.db.insert(companyMemberships).values({
      companyId: company.companyId,
      principalType: "agent",
      principalId: agentId,
      status: "active",
      membershipRole: "member",
    });
    await ctx.db.insert(principalPermissionGrants).values({
      companyId: company.companyId,
      principalType: "agent",
      principalId: agentId,
      permissionKey: options.grant ?? "agents:suggest-changes",
    });
    await ctx.db.insert(agentApiKeys).values({
      companyId: company.companyId,
      agentId,
      name: "key",
      responsibleUserId: company.userId,
      keyHash: createHash("sha256").update(token).digest("hex"),
    });
    await ctx.db.insert(heartbeatRuns).values({ id: runId, companyId: company.companyId, agentId, status: "running" });

    const asAgent = (method: "patch" | "post", url: string) =>
      request(agentApp)[method](`/api${url}`)
        .set("Authorization", `Bearer ${token}`)
        .set("X-Paperclip-Run-Id", runId);
    const boardApp = routeApp(ctx.db, company.actor, agentRoutes, onboardingSeedRoutes);
    const stored = async (id = agentId) =>
      (await ctx.db.select(PICKED).from(agents).where(eq(agents.id, id)))[0]!;
    return { ...company, agentId, asAgent, boardApp, stored };
  }

  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** An accepted profile approval from an earlier run. Returns a consumed check. */
  async function approveProfileChange(seeded: Seeded) {
    const issueId = randomUUID();
    const sourceRunId = randomUUID();
    const interactionId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId: seeded.companyId, agentId: seeded.agentId, status: "succeeded",
    });
    await ctx.db.insert(issues).values({
      id: issueId, companyId: seeded.companyId, title: "Profile proposal", status: "in_review", priority: "medium",
    });
    await ctx.db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId: seeded.companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: seeded.agentId,
      payload: {
        version: 1,
        prompt: "Apply this profile change?",
        detailsMarkdown: "```diff\n+profile\n```",
        target: { type: "custom", key: `agent:${seeded.agentId}:profile`, revisionId: "v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: seeded.userId,
      resolvedAt: new Date(),
    });
    return async () => {
      const [row] = await ctx.db.select({ result: issueThreadInteractions.result })
        .from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId));
      return Boolean((row!.result as { consumedAt?: string }).consumedAt);
    };
  }

  /** Saves `values` as the board and returns the id of the revision that holds them. */
  async function boardSaves(seeded: Seeded, values: Record<string, unknown>) {
    const before = await ctx.db.select({ id: agentConfigRevisions.id }).from(agentConfigRevisions)
      .where(eq(agentConfigRevisions.agentId, seeded.agentId));
    const response = await request(seeded.boardApp).patch(`/api/agents/${seeded.agentId}`).send(values);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const after = await ctx.db.select({ id: agentConfigRevisions.id }).from(agentConfigRevisions)
      .where(eq(agentConfigRevisions.agentId, seeded.agentId));
    const known = new Set(before.map((row) => row.id));
    return after.find((row) => !known.has(row.id))!.id;
  }

  describe("direct update", () => {
    it.each(PROFILE_FIELDS)("asks for approval when %s comes with another field", async (field: ProfileField) => {
      const seeded = await seed();
      const before = await seeded.stored();

      const response = await seeded.asAgent("patch", `/agents/${seeded.agentId}`)
        .send({ [field]: REQUESTED[field], icon: "bot" });
      const after = await seeded.stored();
      trace(`mixed update ${field}`, {
        status: response.status,
        before: { [field]: before[field], icon: before.icon },
        after: { [field]: after[field], icon: after.icon },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(403);
      expect(response.body.details).toMatchObject(NEEDS_APPROVAL);
      expect(after).toEqual(before);
    });

    it("keeps the approval requirement for an unchanged profile field in a mixed update", async () => {
      const seeded = await seed();

      const response = await seeded.asAgent("patch", `/agents/${seeded.agentId}`)
        .send({ title: SAVED.title, icon: "bot" });

      expect(response.status).toBe(403);
      expect(response.body.details).toMatchObject(NEEDS_APPROVAL);
      expect((await seeded.stored()).icon).toBeNull();
    });

    it("lets an agent update its own other fields without an approval", async () => {
      const seeded = await seed();

      const response = await seeded.asAgent("patch", `/agents/${seeded.agentId}`).send({ icon: "bot" });
      const after = await seeded.stored();
      trace("control: no profile field", { status: response.status, before: { icon: null }, after: { icon: after.icon } });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(after.icon).toBe("bot");
    });

    it.each([
      ["profile only", { title: REQUESTED.title }],
      ["mixed", { title: REQUESTED.title, icon: "bot" }],
    ])("applies an approved %s change", async (label, body) => {
      const seeded = await seed();
      await approveProfileChange(seeded);

      const response = await seeded.asAgent("patch", `/agents/${seeded.agentId}`).send(body);
      const after = await seeded.stored();
      trace(`control: approved ${label}`, {
        status: response.status, before: { title: SAVED.title, icon: null }, after: { title: after.title, icon: after.icon },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(after).toMatchObject(body);
    });

    it("uses the approval up once a mixed update applies", async () => {
      const seeded = await seed();
      const consumed = await approveProfileChange(seeded);
      const patch = (title: string) =>
        seeded.asAgent("patch", `/agents/${seeded.agentId}`).send({ title, icon: "bot" });

      expect((await patch(REQUESTED.title)).status).toBe(200);
      expect(await consumed()).toBe(true);
      expect((await patch("Another title")).status).toBe(403);
    });

    it("keeps the approval when the request fails another check", async () => {
      const seeded = await seed();
      const consumed = await approveProfileChange(seeded);

      const response = await seeded.asAgent("patch", `/agents/${seeded.agentId}`)
        .send({ title: REQUESTED.title, defaultEnvironmentId: randomUUID() });

      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect((await seeded.stored()).title).toBe(SAVED.title);
      expect(await consumed()).toBe(false);
    });

    it("applies a mixed change for an agent with the direct grant", async () => {
      const seeded = await seed({ grant: "agents:configure" });

      const response = await seeded.asAgent("patch", `/agents/${seeded.agentId}`)
        .send({ title: REQUESTED.title, icon: "bot" });
      const after = await seeded.stored();
      trace("control: direct grant, mixed", {
        status: response.status, before: { title: SAVED.title, icon: null }, after: { title: after.title, icon: after.icon },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(after).toMatchObject({ title: REQUESTED.title, icon: "bot" });
    });

    it("leaves a board mixed update unchanged", async () => {
      const seeded = await seed();

      const response = await request(seeded.boardApp).patch(`/api/agents/${seeded.agentId}`)
        .send({ ...REQUESTED, icon: "bot" });
      const after = await seeded.stored();
      trace("control: board, mixed", {
        status: response.status, before: { ...SAVED, icon: null }, after: { ...after, permissions: undefined },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(after).toMatchObject({ ...REQUESTED, icon: "bot" });
    });

    it("lets the board creator of a setup draft save an unchanged name with other fields", async () => {
      const seeded = await seed();
      // A board user who may create agents, and may not configure them.
      const userId = `user-${randomUUID()}`;
      await ctx.db.insert(companyMemberships).values({
        companyId: seeded.companyId, principalType: "user", principalId: userId,
        status: "active", membershipRole: "member",
      });
      await ctx.db.insert(principalPermissionGrants).values({
        companyId: seeded.companyId, principalType: "user", principalId: userId, permissionKey: "agents:create",
      });
      const draftId = randomUUID();
      await ctx.db.insert(agents).values({
        id: draftId, companyId: seeded.companyId, name: "Draft", role: "engineer", createdByUserId: userId,
        status: "paused", pauseReason: "setup", lifecycleState: "paused", lifecycleHolds: ["setup"],
        adapterType: "http", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      const creator = routeApp(ctx.db, {
        ...seeded.actor,
        userId,
        memberships: [{ companyId: seeded.companyId, membershipRole: "member", status: "active" }],
      }, agentRoutes);

      const mixed = await request(creator).patch(`/api/agents/${draftId}`).send({ name: "Draft", icon: "bot" });
      const profileOnly = await request(creator).patch(`/api/agents/${draftId}`).send({ name: "Other" });

      expect(mixed.status, JSON.stringify(mixed.body)).toBe(200);
      expect(profileOnly.status, JSON.stringify(profileOnly.body)).toBe(403);
      expect(await seeded.stored(draftId)).toMatchObject({ name: "Draft", icon: "bot" });
    });

    it("does not let a runtime settings request carry a profile field", async () => {
      const seeded = await seed();
      const before = await seeded.stored();

      const response = await seeded.asAgent("patch", `/agents/${seeded.agentId}`).send({
        runtimeSettings: { harness: "claude_local", expected: { model: null, aiConnection: null }, model: "m" },
        title: REQUESTED.title,
      });

      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(await seeded.stored()).toEqual(before);
    });
  });

  describe("revision rollback", () => {
    it.each(PROFILE_FIELDS)("asks for approval when the rollback changes %s", async (field: ProfileField) => {
      const seeded = await seed();
      const revisionId = await boardSaves(seeded, { [field]: REQUESTED[field] });
      await boardSaves(seeded, { [field]: SAVED[field] });
      const before = await seeded.stored();

      const response = await seeded.asAgent("post", `/agents/${seeded.agentId}/config-revisions/${revisionId}/rollback`)
        .send({});
      const after = await seeded.stored();
      trace(`rollback ${field}`, { status: response.status, before: { [field]: before[field] }, after: { [field]: after[field] } });

      expect(response.status, JSON.stringify(response.body)).toBe(403);
      expect(response.body.details).toMatchObject(NEEDS_APPROVAL);
      expect(after).toEqual(before);
    });

    it("applies an approved rollback of a profile field", async () => {
      const seeded = await seed();
      const revisionId = await boardSaves(seeded, { title: REQUESTED.title });
      await boardSaves(seeded, { title: SAVED.title });
      await approveProfileChange(seeded);

      const response = await seeded.asAgent("post", `/agents/${seeded.agentId}/config-revisions/${revisionId}/rollback`)
        .send({});
      const after = await seeded.stored();
      trace("control: approved rollback", {
        status: response.status, before: { title: SAVED.title }, after: { title: after.title },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(after.title).toBe(REQUESTED.title);
    });

    it("uses the approval up once a rollback applies", async () => {
      const seeded = await seed();
      const revisionId = await boardSaves(seeded, { title: REQUESTED.title });
      await boardSaves(seeded, { title: SAVED.title });
      const consumed = await approveProfileChange(seeded);

      const response = await seeded.asAgent("post", `/agents/${seeded.agentId}/config-revisions/${revisionId}/rollback`)
        .send({});

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(await consumed()).toBe(true);
    });

    it("keeps the approval when the revision cannot be restored", async () => {
      const seeded = await seed();
      const revisionId = await boardSaves(seeded, { title: REQUESTED.title });
      await boardSaves(seeded, { title: SAVED.title });
      const [revision] = await ctx.db.select({ afterConfig: agentConfigRevisions.afterConfig })
        .from(agentConfigRevisions).where(eq(agentConfigRevisions.id, revisionId));
      await ctx.db.update(agentConfigRevisions)
        .set({ afterConfig: { ...(revision!.afterConfig as Record<string, unknown>), name: "" } })
        .where(eq(agentConfigRevisions.id, revisionId));
      const consumed = await approveProfileChange(seeded);

      const response = await seeded.asAgent("post", `/agents/${seeded.agentId}/config-revisions/${revisionId}/rollback`)
        .send({});

      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(await consumed()).toBe(false);
    });

    it("rejects an agent rollback when the profile changes while it runs", async () => {
      const seeded = await seed();
      const revisionId = await boardSaves(seeded, { icon: "bot" });
      await boardSaves(seeded, { icon: "cpu" });

      let rollback: Promise<request.Response> | undefined;
      await ctx.db.transaction(async (tx) => {
        // Holds the row lock. The route still reads the old name, then its write waits.
        await tx.update(agents).set({ name: "Board Name" }).where(eq(agents.id, seeded.agentId));
        rollback = seeded.asAgent("post", `/agents/${seeded.agentId}/config-revisions/${revisionId}/rollback`)
          .send({}).then((response) => response);
        await vi.waitFor(async () => {
          const waiting = await ctx.db.execute(sql`select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`);
          expect(waiting.length).toBeGreaterThan(0);
        }, { timeout: 10_000, interval: 50 });
      });
      const response = await rollback!;

      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(await seeded.stored()).toMatchObject({ name: "Board Name", icon: "cpu" });
    });

    it("lets an agent roll back when no profile field changes", async () => {
      const seeded = await seed();
      const revisionId = await boardSaves(seeded, { icon: "bot" });
      await boardSaves(seeded, { icon: "cpu" });

      const response = await seeded.asAgent("post", `/agents/${seeded.agentId}/config-revisions/${revisionId}/rollback`)
        .send({});
      const after = await seeded.stored();
      trace("control: rollback, no profile field", {
        status: response.status, before: { icon: "cpu" }, after: { icon: after.icon },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(after.icon).toBe("bot");
    });
  });

  describe("own permissions", () => {
    // A root agent gets the direct grant `agents:configure` by default.
    it("refuses a CEO agent that targets itself", async () => {
      const seeded = await seed({ role: "ceo", grant: "agents:configure" });
      const before = await seeded.stored();

      const response = await seeded.asAgent("patch", `/agents/${seeded.agentId}/permissions`)
        .send({ canCreateAgents: true, canAssignTasks: true });
      const after = await seeded.stored();
      trace("own permissions", {
        status: response.status, before: { permissions: before.permissions }, after: { permissions: after.permissions },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(403);
      expect(response.body.error).toBe("Agents cannot modify their own permissions");
      expect(after).toEqual(before);
    });

    it("lets a CEO agent change a subordinate", async () => {
      const seeded = await seed({ role: "ceo", grant: "agents:configure" });
      const subordinateId = randomUUID();
      await ctx.db.insert(agents).values({
        id: subordinateId, companyId: seeded.companyId, name: "Junior", role: "engineer", reportsTo: seeded.agentId,
        status: "idle", adapterType: "http", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });

      const response = await seeded.asAgent("patch", `/agents/${subordinateId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: true });
      trace("control: subordinate permissions", { status: response.status });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
    });
  });

  describe("onboarding seed", () => {
    const seedBody = (name: string, revision: string) => ({
      revision: revision.repeat(32),
      mission: `${name} mission`,
      agent: { name, role: `${name} title` },
      firstTask: { title: "First", details: "Details" },
    });

    it("refuses an agent credential and leaves goal and CEO unchanged", async () => {
      const seeded = await seed();
      const applied = await request(seeded.boardApp)
        .post(`/api/companies/${seeded.companyId}/onboarding-seed`).send(seedBody("Ada", "a"));
      expect(applied.status, JSON.stringify(applied.body)).toBe(200);
      const state = async () => ({
        goal: await ctx.db.select({ title: goals.title, description: goals.description })
          .from(goals).where(eq(goals.companyId, seeded.companyId)),
        ceo: await seeded.stored(applied.body.agentId),
      });
      const before = await state();

      const response = await seeded.asAgent("post", `/companies/${seeded.companyId}/onboarding-seed`)
        .send(seedBody("Bea", "b"));
      const after = await state();
      trace("onboarding seed, agent", {
        status: response.status,
        before: { goal: before.goal, name: before.ceo.name, title: before.ceo.title },
        after: { goal: after.goal, name: after.ceo.name, title: after.ceo.title },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(403);
      expect(after).toEqual(before);
    });
  });
});
