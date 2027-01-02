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
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { routineRoutes } from "../routes/routines.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping task workspace setting route tests: ${support.reason}`);

const marker = "value-marker-7f3a";
const strategy = (key: string, value: unknown) => ({ workspaceStrategy: { type: "git_worktree", [key]: value } });
const refusedSettings: Array<[string, Record<string, unknown>]> = [
  ["workspaceStrategy.worktreeParentDir", strategy("worktreeParentDir", `/tmp/${marker}`)],
  ["workspaceStrategy.provisionCommand", strategy("provisionCommand", marker)],
  ["workspaceStrategy.runtimeProvisionCommand", strategy("runtimeProvisionCommand", marker)],
  ["workspaceStrategy.teardownCommand", strategy("teardownCommand", marker)],
  ["workspaceRuntime", { workspaceRuntime: { note: marker } }],
  ["networkEgress", { networkEgress: { allowFqdns: [`${marker}.example.test`] } }],
  ["environmentId", { environmentId: null }],
  ["environmentId", { environmentId: randomUUID() }],
];
const badValues: Array<[string, string, string]> = [
  ["baseRef", "a leading dash", `--${marker}`],
  ["baseRef", "a leading dash after spaces", `  -${marker}`],
  ["baseRef", "a control character", `${marker}\n${marker}`],
  ["branchTemplate", "a leading dash", `-${marker}`],
  ["branchTemplate", "a control character", `${marker}\u0000`],
];
const allowedSettings = {
  mode: "isolated_workspace",
  sharedWorkspaceConcurrency: "serialize",
  workspaceStrategy: { type: "git_worktree", baseRef: "origin/main", branchTemplate: "{{issue.identifier}}" },
};

describePostgres("task workspace settings use an allow-list: issue and routine routes", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app: express.Express;
  let routineId: string;
  const companyId = randomUUID();
  const writerId = randomUUID();
  const targetId = randomUUID();
  const writerRunId = randomUUID();
  const projectId = randomUUID();
  const responsibleUserId = randomUUID();
  const token = `fixture-${randomUUID()}`;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-task-workspace-settings-routes-");
    db = createDb(temporary.connectionString);
    // Without this the issue service drops the field and the accept tests prove nothing.
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `W${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    // An agent key needs a responsible user who is an active company member.
    await db.insert(authUsers).values({
      id: responsibleUserId, name: "Owner", email: `${responsibleUserId}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: responsibleUserId, status: "active", membershipRole: "owner",
    });
    // Wake on demand is off: an assignment wake must not start a run in this route test.
    const runtimeConfig = { heartbeat: { enabled: false, wakeOnDemand: false } };
    await db.insert(agents).values([
      { id: writerId, companyId, name: "Writer", role: "ceo", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig, permissions: {} },
      { id: targetId, companyId, name: "Target", role: "engineer", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig, permissions: {} },
    ]);
    await db.insert(agentApiKeys).values({
      agentId: writerId, companyId, responsibleUserId, name: "Writer key", keyHash: createHash("sha256").update(token).digest("hex"),
    });
    // An agent update needs a heartbeat run that belongs to the agent.
    await db.insert(heartbeatRuns).values({
      id: writerRunId, companyId, agentId: writerId, invocationSource: "manual", status: "running", startedAt: new Date(),
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Project", status: "in_progress" });
    await db.insert(projectWorkspaces).values({
      companyId, projectId, name: "Primary", sourceType: "local_path", cwd: "/tmp/task-workspace-settings", isPrimary: true,
    });
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "local_trusted" }));
    app.use("/api", issueRoutes(db, {} as any));
    app.use("/api", routineRoutes(db));
    app.use(errorHandler);
    const routine = await request(app).post(`/api/companies/${companyId}/routines`)
      .send({ title: "Writer routine", projectId, assigneeAgentId: writerId, concurrencyPolicy: "always_enqueue" });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    routineId = routine.body.id;
  }, 60_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  const asAgent = (test: request.Test) =>
    test.set("Authorization", `Bearer ${token}`).set("X-Paperclip-Run-Id", writerRunId);
  const countIssues = async () => (await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).length;
  const readIssue = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  async function seedIssue(executionWorkspaceSettings: Record<string, unknown> | null = null) {
    const [row] = await db.insert(issues).values({
      companyId, projectId, title: "Own task", status: "todo", priority: "medium", assigneeAgentId: writerId,
      executionWorkspaceSettings,
    }).returning();
    return row!;
  }
  // A new title each time: the create route returns an open task with the same title.
  const createTask = (body: Record<string, unknown>) =>
    asAgent(request(app).post(`/api/companies/${companyId}/issues`))
      .send({ title: `For another agent ${randomUUID()}`, projectId, assigneeAgentId: targetId, ...body });
  function expectRefused(response: request.Response, status: number, path: string) {
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect(response.body.error).toContain(`executionWorkspaceSettings.${path}`);
    expect(JSON.stringify(response.body)).not.toContain(marker);
  }

  it.each(refusedSettings)("refuses %s on create for an agent", async (path, executionWorkspaceSettings) => {
    const before = await countIssues();
    const response = await createTask({ executionWorkspaceSettings });
    expectRefused(response, 403, path);
    expect(await countIssues()).toBe(before);
  });

  it.each(badValues)("refuses a %s with %s for an agent", async (key, _name, value) => {
    const before = await countIssues();
    const response = await createTask({ executionWorkspaceSettings: strategy(key, value) });
    expectRefused(response, 400, `workspaceStrategy.${key}`);
    expect(await countIssues()).toBe(before);
  });

  it("accepts the allow-listed settings from an agent", async () => {
    const created = await createTask({ executionWorkspaceSettings: allowedSettings });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await readIssue(created.body.id)).executionWorkspaceSettings).toEqual(allowedSettings);
    const existing = await createTask({
      executionWorkspaceSettings: {
        mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", existingBranch: "topic/one" },
      },
    });
    expect(existing.status, JSON.stringify(existing.body)).toBe(201);
    const empty = await createTask({ executionWorkspaceSettings: null });
    expect(empty.status, JSON.stringify(empty.body)).toBe(201);
  });

  it("does not change board writes", async () => {
    const executionWorkspaceSettings = {
      ...allowedSettings,
      workspaceStrategy: { ...allowedSettings.workspaceStrategy, worktreeParentDir: "/tmp/board-worktrees" },
      networkEgress: { allowFqdns: ["example.test"], allowCidrs: [] },
    };
    const created = await request(app).post(`/api/companies/${companyId}/issues`)
      .send({ title: "Board task", projectId, assigneeAgentId: targetId, executionWorkspaceSettings });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await readIssue(created.body.id)).executionWorkspaceSettings).toMatchObject(executionWorkspaceSettings);
  });

  it("refuses other settings on child create", async () => {
    const parent = await seedIssue();
    const before = await countIssues();
    const response = await asAgent(request(app).post(`/api/issues/${parent.id}/children`))
      .send({ title: "Child", assigneeAgentId: targetId, executionWorkspaceSettings: strategy("worktreeParentDir", `/tmp/${marker}`) });
    expectRefused(response, 403, "workspaceStrategy.worktreeParentDir");
    expect(await countIssues()).toBe(before);
  });

  it("refuses other settings on accepted-plan decompositions", async () => {
    const source = await seedIssue();
    const before = await countIssues();
    const response = await asAgent(request(app).post(`/api/issues/${source.id}/accepted-plan-decompositions`))
      .send({
        acceptedPlanRevisionId: randomUUID(),
        children: [
          { title: "First", status: "todo", assigneeAgentId: targetId },
          {
            title: "Second", status: "todo", assigneeAgentId: targetId,
            executionWorkspaceSettings: { networkEgress: { allowFqdns: [`${marker}.example.test`] } },
          },
        ],
      });
    expectRefused(response, 403, "networkEgress");
    expect(await countIssues()).toBe(before);
  });

  it.each([
    ["without a comment", {}],
    ["with a comment", { comment: "Please look" }],
  ])("refuses other settings on update %s", async (_name, extra) => {
    const issue = await seedIssue({ mode: "shared_workspace" });
    const response = await asAgent(request(app).patch(`/api/issues/${issue.id}`))
      .send({ ...extra, title: "Changed", assigneeAgentId: targetId, executionWorkspaceSettings: { workspaceRuntime: { note: marker } } });
    expectRefused(response, 403, "workspaceRuntime");
    expect(await readIssue(issue.id)).toMatchObject({
      title: "Own task", assigneeAgentId: writerId, executionWorkspaceSettings: { mode: "shared_workspace" },
    });
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id))).toHaveLength(0);
  });

  it("accepts an allow-listed update and a clear from an agent", async () => {
    const issue = await seedIssue();
    const update = await asAgent(request(app).patch(`/api/issues/${issue.id}`))
      .send({ executionWorkspaceSettings: { mode: "shared_workspace" } });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    expect((await readIssue(issue.id)).executionWorkspaceSettings).toEqual({ mode: "shared_workspace" });
    const clear = await asAgent(request(app).patch(`/api/issues/${issue.id}`)).send({ executionWorkspaceSettings: null });
    expect(clear.status, JSON.stringify(clear.body)).toBe(200);
    expect((await readIssue(issue.id)).executionWorkspaceSettings).toBeNull();
  });

  it.each(refusedSettings)("refuses %s on a routine run by an agent", async (path, executionWorkspaceSettings) => {
    const before = await countIssues();
    const response = await asAgent(request(app).post(`/api/routines/${routineId}/run`))
      .send({ assigneeAgentId: targetId, executionWorkspaceSettings });
    expectRefused(response, 403, path);
    expect(await countIssues()).toBe(before);
  });

  it("accepts the allow-listed settings on a routine run by an agent", async () => {
    const response = await asAgent(request(app).post(`/api/routines/${routineId}/run`))
      .send({ executionWorkspaceSettings: allowedSettings });
    expect(response.status, JSON.stringify(response.body)).toBe(202);
    expect((await readIssue(response.body.linkedIssueId)).executionWorkspaceSettings).toEqual(allowedSettings);
  });

  describe("provider/model values in task adapter overrides", () => {
    const createWithModel = (model: string) => createTask({ assigneeAdapterOverrides: { adapterConfig: { model } } });

    it.each([`provider/-${marker}`, `provider/ --${marker}`, `a/b/-${marker}`])(
      "refuses a model with a part that starts with a dash (%#)",
      async (model) => {
        const before = await countIssues();
        const response = await createWithModel(model);
        expect(response.status, JSON.stringify(response.body)).toBe(400);
        expect(response.body.error).toContain("assigneeAdapterOverrides.adapterConfig.model");
        expect(JSON.stringify(response.body)).not.toContain(marker);
        expect(await countIssues()).toBe(before);
      },
    );

    it("accepts a model with dashes inside its parts", async () => {
      const response = await createWithModel("open-router/vendor/model-1-mini");
      expect(response.status, JSON.stringify(response.body)).toBe(201);
    });
  });
});
