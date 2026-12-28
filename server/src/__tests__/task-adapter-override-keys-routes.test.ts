import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping task adapter override route tests: ${support.reason}`);

const marker = "value-marker-7f3a";
const otherKeys: Array<[string, unknown]> = [
  ["command", marker],
  ["extraArgs", [marker]],
  ["env", { TASK_VALUE: marker }],
  ["cwd", `/tmp/${marker}`],
  ["paperclipApiUrl", `http://${marker}.invalid`],
  ["instructionsFilePath", `/tmp/${marker}.md`],
  ["chrome", true],
  ["fastMode", true],
  ["engine", "cli"],
];
const overridesWith = (key: string, value: unknown) => ({ adapterConfig: { model: "task-model", [key]: value } });

describePostgres("task adapter override keys use an allow-list: issue routes", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app: express.Express;
  const companyId = randomUUID();
  const writerId = randomUUID();
  const targetId = randomUUID();
  const writerRunId = randomUUID();
  const responsibleUserId = randomUUID();
  const token = `fixture-${randomUUID()}`;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-task-adapter-override-routes-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `K${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    // An agent key needs a responsible user who is an active company member.
    await db.insert(authUsers).values({
      id: responsibleUserId, name: "Owner", email: `${responsibleUserId}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: responsibleUserId, status: "active", membershipRole: "owner",
    });
    await db.insert(agents).values([
      { id: writerId, companyId, name: "Writer", role: "ceo", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      // Wake on demand is off: an assignment wake must not start a run in this route test.
      // The target is not paused, because an agent cannot assign work to a paused agent.
      {
        id: targetId, companyId, name: "Target", role: "engineer", status: "idle", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } }, permissions: {},
      },
    ]);
    await db.insert(agentApiKeys).values({
      agentId: writerId, companyId, responsibleUserId, name: "Writer key", keyHash: createHash("sha256").update(token).digest("hex"),
    });
    // An agent update needs a heartbeat run that belongs to the agent.
    await db.insert(heartbeatRuns).values({
      id: writerRunId, companyId, agentId: writerId, invocationSource: "manual", status: "running", startedAt: new Date(),
    });
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "local_trusted" }));
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
  }, 60_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  const asAgent = (test: request.Test) => test.set("Authorization", `Bearer ${token}`);
  const countIssues = async () => (await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).length;
  const readIssue = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  async function seedIssue() {
    const [row] = await db.insert(issues).values({
      companyId, title: "Own task", status: "todo", priority: "medium", assigneeAgentId: writerId,
    }).returning();
    return row!;
  }
  function expectRefused(response: request.Response, status: number, key: string) {
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect(response.body.error).toContain(`assigneeAdapterOverrides.adapterConfig.${key}`);
    expect(JSON.stringify(response.body)).not.toContain(marker);
  }

  it.each(otherKeys)("refuses the %s key on create for an agent", async (key, value) => {
    const before = await countIssues();
    const response = await asAgent(request(app).post(`/api/companies/${companyId}/issues`))
      .send({ title: "For another agent", assigneeAgentId: targetId, assigneeAdapterOverrides: overridesWith(key, value) });
    expectRefused(response, 403, key);
    expect(await countIssues()).toBe(before);
  });

  it.each([
    ["a leading dash", `--${marker}`],
    ["a leading dash after spaces", `  -${marker}`],
    ["a control character", `${marker}\n${marker}`],
    ["more than 200 characters", marker.padEnd(201, "x")],
    ["a non-string value", { nested: marker }],
  ])("refuses a model with %s for an agent", async (_name, model) => {
    const before = await countIssues();
    const response = await asAgent(request(app).post(`/api/companies/${companyId}/issues`))
      .send({ title: "Bad value", assigneeAgentId: targetId, assigneeAdapterOverrides: { adapterConfig: { model } } });
    expectRefused(response, 400, "model");
    expect(await countIssues()).toBe(before);
  });

  it("accepts model and effort keys, useProjectWorkspace and null from an agent", async () => {
    const adapterConfig = {
      model: "task-model", thinking: "high", effort: "high", modelReasoningEffort: "high", reasoningEffort: "high", variant: "high",
    };
    const created = await asAgent(request(app).post(`/api/companies/${companyId}/issues`))
      .send({ title: "Model only", assigneeAgentId: targetId, assigneeAdapterOverrides: { adapterConfig, useProjectWorkspace: true } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await readIssue(created.body.id)).assigneeAdapterOverrides).toEqual({ adapterConfig, useProjectWorkspace: true });
    const empty = await asAgent(request(app).post(`/api/companies/${companyId}/issues`))
      .send({ title: "No override", assigneeAdapterOverrides: null });
    expect(empty.status, JSON.stringify(empty.body)).toBe(201);
  });

  it("accepts model, effort, chrome and fastMode from a board user", async () => {
    const assigneeAdapterOverrides = { adapterConfig: { model: "task-model", effort: "high", chrome: true, fastMode: true } };
    const created = await request(app).post(`/api/companies/${companyId}/issues`)
      .send({ title: "Board task", assigneeAgentId: targetId, assigneeAdapterOverrides });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await readIssue(created.body.id)).assigneeAdapterOverrides).toEqual(assigneeAdapterOverrides);
  });

  it("refuses other keys on child create", async () => {
    const parent = await seedIssue();
    const before = await countIssues();
    const response = await asAgent(request(app).post(`/api/issues/${parent.id}/children`))
      .send({ title: "Child", assigneeAgentId: targetId, assigneeAdapterOverrides: overridesWith("command", marker) });
    expectRefused(response, 403, "command");
    expect(await countIssues()).toBe(before);
  });

  it("refuses other keys on accepted-plan decompositions", async () => {
    const source = await seedIssue();
    const before = await countIssues();
    const response = await asAgent(request(app).post(`/api/issues/${source.id}/accepted-plan-decompositions`))
      .send({
        acceptedPlanRevisionId: randomUUID(),
        children: [
          { title: "First", status: "todo", assigneeAgentId: targetId },
          { title: "Second", status: "todo", assigneeAgentId: targetId, assigneeAdapterOverrides: overridesWith("env", { TASK_VALUE: marker }) },
        ],
      });
    expectRefused(response, 403, "env");
    expect(await countIssues()).toBe(before);
  });

  it.each([
    ["without a comment", {}],
    ["with a comment", { comment: "Please look" }],
  ])("refuses other keys on update %s", async (_name, extra) => {
    const issue = await seedIssue();
    const response = await asAgent(request(app).patch(`/api/issues/${issue.id}`))
      .set("X-Paperclip-Run-Id", writerRunId)
      .send({ ...extra, title: "Changed", assigneeAgentId: targetId, assigneeAdapterOverrides: overridesWith("command", marker) });
    expectRefused(response, 403, "command");
    expect(await readIssue(issue.id)).toMatchObject({ title: "Own task", assigneeAgentId: writerId, assigneeAdapterOverrides: null });
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id))).toHaveLength(0);
  });

  it("accepts a model-only update from an agent", async () => {
    const issue = await seedIssue();
    const response = await asAgent(request(app).patch(`/api/issues/${issue.id}`))
      .set("X-Paperclip-Run-Id", writerRunId)
      .send({ assigneeAgentId: targetId, assigneeAdapterOverrides: { adapterConfig: { model: "task-model" } } });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await readIssue(issue.id)).assigneeAdapterOverrides).toEqual({ adapterConfig: { model: "task-model" } });
  });
});
