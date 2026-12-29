import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, executionWorkspaces, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { withPluginInteractionOrigin } from "../services/plugin-interaction-context.js";

// An issue's lock holder (checkoutRunId / executionRunId) must be a run of the
// acting agent in the issue's company. The cases go through the real callers
// (issue service, plugin host, HTTP routes).
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

const FOREIGN_RUNS = [
  { foreign: "peerRunId" as const, kind: "a run of another agent" },
  { foreign: "otherCompanyRunId" as const, kind: "a run of another company" },
];

const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as never;

describeEmbeddedPostgres("issue lock holder is a run of the acting agent", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-issue-lock-holder-run-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `H${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seed() {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const agentId = randomUUID();
    const peerAgentId = randomUUID();
    await db.insert(agents).values([agentId, peerAgentId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Assignee" : "Peer", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    const ownRunId = randomUUID();
    const peerRunId = randomUUID();
    // Same agent id, other company: only the company condition can refuse it.
    const otherCompanyRunId = randomUUID();
    const live = { status: "running", invocationSource: "manual" as const, startedAt: new Date() };
    await db.insert(heartbeatRuns).values([
      { id: ownRunId, companyId, agentId, ...live },
      { id: peerRunId, companyId, agentId: peerAgentId, ...live },
      { id: otherCompanyRunId, companyId: otherCompanyId, agentId, ...live },
    ]);
    return { companyId, agentId, ownRunId, peerRunId, otherCompanyRunId };
  }

  async function seedRun(companyId: string, agentId: string, status: string) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId, agentId, status, invocationSource: "manual" });
    return id;
  }

  async function seedIssue(companyId: string, values: Partial<typeof issues.$inferInsert>) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, title: "Lock holder", priority: "medium", status: "todo", ...values });
    return id;
  }

  // Terminal checkout run plus a live execution run: the state that reaches
  // the stale-checkout adoption.
  async function seedStaleCheckout(companyId: string, agentId: string) {
    return seedIssue(companyId, {
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: await seedRun(companyId, agentId, "failed"),
      executionRunId: await seedRun(companyId, agentId, "queued"),
      executionLockedAt: new Date(),
    });
  }

  async function seedUnownedCheckout(companyId: string, agentId: string, executionRunId: string | null = null) {
    return seedIssue(companyId, { status: "in_progress", assigneeAgentId: agentId, executionRunId });
  }

  const readIssue = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  const readActivity = (issueId: string) => db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
  const locks = async (id: string) => {
    const { checkoutRunId, executionRunId } = await readIssue(id);
    return { checkoutRunId, executionRunId };
  };

  // The plugin host takes an agent id only for the invoking agent or a managed
  // one. The call is made inside an invocation of the agent's own run, so the
  // agent is allowed and only the run id that the plugin sends can be refused.
  function assertCheckoutOwnerAsPlugin(
    seeded: { companyId: string; agentId: string; ownRunId: string },
    issueId: string,
    actorRunId: string,
  ) {
    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", eventBus);
    return withPluginInteractionOrigin(
      { companyId: seeded.companyId, agentId: seeded.agentId, runId: seeded.ownRunId },
      () => services.issues.assertCheckoutOwner({
        issueId, companyId: seeded.companyId, actorAgentId: seeded.agentId, actorRunId,
      }),
    );
  }

  describe.each(FOREIGN_RUNS)("$kind", ({ foreign }) => {
    it("cannot adopt a stale checkout", async () => {
      const seeded = await seed();
      const issueId = await seedStaleCheckout(seeded.companyId, seeded.agentId);
      const before = await readIssue(issueId);

      await expect(issueService(db).assertCheckoutOwner(issueId, seeded.agentId, seeded[foreign]))
        .rejects.toMatchObject({ status: 409 });

      expect(await readIssue(issueId)).toEqual(before);
    });

    it("cannot adopt an unowned checkout", async () => {
      const seeded = await seed();
      const issueId = await seedUnownedCheckout(seeded.companyId, seeded.agentId);
      const before = await readIssue(issueId);

      await expect(issueService(db).assertCheckoutOwner(issueId, seeded.agentId, seeded[foreign]))
        .rejects.toMatchObject({ status: 409 });

      expect(await readIssue(issueId)).toEqual(before);
    });

    it("cannot take over the assignee's scheduled retry", async () => {
      const seeded = await seed();
      const retryRunId = await seedRun(seeded.companyId, seeded.agentId, "scheduled_retry");
      const issueId = await seedUnownedCheckout(seeded.companyId, seeded.agentId, retryRunId);
      const before = await readIssue(issueId);

      await expect(issueService(db).assertCheckoutOwner(issueId, seeded.agentId, seeded[foreign]))
        .rejects.toMatchObject({ status: 409 });

      expect(await readIssue(issueId)).toEqual(before);
      const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retryRunId));
      expect(retry!.status).toBe("scheduled_retry");
    });

    it("cannot check out a free issue", async () => {
      const seeded = await seed();
      const issueId = await seedIssue(seeded.companyId, {});
      const before = await readIssue(issueId);

      await expect(issueService(db).checkout(issueId, seeded.agentId, ["todo"], seeded[foreign]))
        .rejects.toMatchObject({ status: 403, details: { code: "checkout_run_not_owned" } });

      expect(await readIssue(issueId)).toEqual(before);
    });

    it("is refused before a terminal execution lock is cleared or adopted", async () => {
      const seeded = await seed();
      const issueId = await seedIssue(seeded.companyId, {
        assigneeAgentId: seeded.agentId,
        executionRunId: await seedRun(seeded.companyId, seeded.agentId, "failed"),
        executionLockedAt: new Date(),
      });
      const before = await readIssue(issueId);

      await expect(issueService(db).checkout(issueId, seeded.agentId, ["todo"], seeded[foreign]))
        .rejects.toMatchObject({ status: 403 });

      expect(await readIssue(issueId)).toEqual(before);
    });

    it.each([
      { state: "stale", seedState: seedStaleCheckout },
      { state: "unowned", seedState: seedUnownedCheckout },
    ])("is refused by the plugin host for a $state checkout", async ({ seedState }) => {
      const seeded = await seed();
      const issueId = await seedState(seeded.companyId, seeded.agentId);
      const before = await readIssue(issueId);

      await expect(assertCheckoutOwnerAsPlugin(seeded, issueId, seeded[foreign]))
        .rejects.toMatchObject({ status: 409 });

      expect(await readIssue(issueId)).toEqual(before);
      expect(await readActivity(issueId)).toEqual([]);
    });

    function appFor(companyId: string, agentId: string, runId: string) {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        // An agent API key takes the run id from the request header.
        req.actor = { type: "agent", agentId, companyId, runId, source: "agent_key" };
        next();
      });
      app.use("/api", issueRoutes(db, {} as never));
      app.use(errorHandler);
      return app;
    }

    it("is refused by POST /checkout", async () => {
      const seeded = await seed();
      const issueId = await seedIssue(seeded.companyId, { assigneeAgentId: seeded.agentId });
      const before = await readIssue(issueId);

      const res = await request(appFor(seeded.companyId, seeded.agentId, seeded[foreign]))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId: seeded.agentId, expectedStatuses: ["todo"] });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).toMatchObject({ code: "checkout_run_not_owned" });
      expect(await readIssue(issueId)).toEqual(before);
    });

    it("is refused by POST /checkout before a closed workspace is reopened", async () => {
      const seeded = await seed();
      const workspaceId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: workspaceId, companyId: seeded.companyId, mode: "isolated_workspace",
        strategyType: "git_worktree", name: "Closed", status: "archived", closedAt: new Date(),
      });
      const issueId = await seedIssue(seeded.companyId, {
        assigneeAgentId: seeded.agentId, executionWorkspaceId: workspaceId,
      });
      const readWorkspace = async () =>
        (await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspaceId)))[0]!;
      const before = { issue: await readIssue(issueId), workspace: await readWorkspace() };

      const res = await request(appFor(seeded.companyId, seeded.agentId, seeded[foreign]))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId: seeded.agentId, expectedStatuses: ["todo"] });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).toMatchObject({ code: "checkout_run_not_owned" });
      expect({ issue: await readIssue(issueId), workspace: await readWorkspace() }).toEqual(before);
    });

    it("is refused by PATCH on an issue in progress", async () => {
      const seeded = await seed();
      const issueId = await seedUnownedCheckout(seeded.companyId, seeded.agentId);
      const before = await readIssue(issueId);

      const res = await request(appFor(seeded.companyId, seeded.agentId, seeded[foreign]))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Renamed" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(await readIssue(issueId)).toEqual(before);
    });
  });

  it("lets the agent's own run adopt a stale and an unowned checkout through the plugin host", async () => {
    const seeded = await seed();
    for (const issueId of [
      await seedStaleCheckout(seeded.companyId, seeded.agentId),
      await seedUnownedCheckout(seeded.companyId, seeded.agentId),
    ]) {
      await assertCheckoutOwnerAsPlugin(seeded, issueId, seeded.ownRunId);
      expect(await locks(issueId)).toEqual({ checkoutRunId: seeded.ownRunId, executionRunId: seeded.ownRunId });
    }
  });

  it("lets the agent's own run check out a free issue", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded.companyId, {});

    await issueService(db).checkout(issueId, seeded.agentId, ["todo"], seeded.ownRunId);

    expect(await locks(issueId)).toEqual({ checkoutRunId: seeded.ownRunId, executionRunId: seeded.ownRunId });
  });

  it("keeps checkout without a run id working", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded.companyId, {});

    await issueService(db).checkout(issueId, seeded.agentId, ["todo"], null);

    expect(await readIssue(issueId)).toMatchObject({
      status: "in_progress", assigneeAgentId: seeded.agentId, checkoutRunId: null, executionRunId: null,
    });
  });
});
