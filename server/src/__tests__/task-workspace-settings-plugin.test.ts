import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping task workspace setting plugin tests: ${support.reason}`);

const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as any;
const marker = "value-marker-7f3a";
const refused: Array<[string, unknown]> = [
  ["workspaceStrategy.worktreeParentDir", { workspaceStrategy: { type: "git_worktree", worktreeParentDir: `/tmp/${marker}` } }],
  ["workspaceStrategy.provisionCommand", { workspaceStrategy: { type: "git_worktree", provisionCommand: marker } }],
  ["workspaceRuntime", { workspaceRuntime: { services: [{ name: "app", command: marker }] } }],
  ["networkEgress", { networkEgress: { allowFqdns: [`${marker}.example.test`] } }],
  ["environmentId", { environmentId: null }],
];
// A worker sends plain JSON: the host gets no request schema in front of it.
const invalid: Array<[string, unknown]> = [
  ["executionWorkspaceSettings", marker],
  ["executionWorkspaceSettings.workspaceStrategy", { workspaceStrategy: marker }],
  ["executionWorkspaceSettings.mode", { mode: { nested: marker } }],
  ["executionWorkspaceSettings.workspaceStrategy.baseRef", { workspaceStrategy: { type: "git_worktree", baseRef: `-${marker}` } }],
];

describePostgres("task workspace settings use an allow-list: plugin host", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-task-workspace-settings-plugin-");
    db = createDb(temporary.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `V${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Target", role: "engineer", status: "paused", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
  }, 60_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  const services = () => buildHostServices(db, "plugin-record-id", "paperclip.missions", eventBus);
  const companyIssues = () => db.select().from(issues).where(eq(issues.companyId, companyId));
  const readIssue = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  const create = (executionWorkspaceSettings: unknown) => services().issues.create({
    companyId, title: "Plugin task", assigneeAgentId: agentId,
    executionWorkspaceSettings: executionWorkspaceSettings as Record<string, unknown>,
  });

  it.each(refused)("refuses %s on create", async (path, settings) => {
    const before = (await companyIssues()).length;
    await expect(create(settings)).rejects.toThrow(`executionWorkspaceSettings.${path}`);
    expect(await companyIssues()).toHaveLength(before);
  });

  it.each(invalid)("refuses a bad value for %s on create", async (path, settings) => {
    const before = (await companyIssues()).length;
    const error = await create(settings).then(() => null, (caught: Error) => caught);
    expect(error?.message).toContain(path);
    expect(error?.message).not.toContain(marker);
    expect(await companyIssues()).toHaveLength(before);
  });

  it.each(refused)("refuses %s on update", async (path, settings) => {
    const issue = await create({ mode: "shared_workspace" });
    await expect(services().issues.update({
      issueId: issue.id, companyId, patch: { title: "Changed", executionWorkspaceSettings: settings },
    })).rejects.toThrow(`executionWorkspaceSettings.${path}`);
    expect(await readIssue(issue.id)).toMatchObject({
      title: "Plugin task", executionWorkspaceSettings: { mode: "shared_workspace" },
    });
  });

  it("accepts allow-listed settings and a clear on create and update", async () => {
    const issue = await create({ mode: "shared_workspace", workspaceStrategy: { type: "git_worktree", baseRef: "main" } });
    expect((await readIssue(issue.id)).executionWorkspaceSettings).toEqual({
      mode: "shared_workspace", workspaceStrategy: { type: "git_worktree", baseRef: "main" },
    });
    await services().issues.update({ issueId: issue.id, companyId, patch: { executionWorkspaceSettings: { mode: "agent_default" } } });
    expect((await readIssue(issue.id)).executionWorkspaceSettings).toEqual({ mode: "agent_default" });
    await services().issues.update({ issueId: issue.id, companyId, patch: { executionWorkspaceSettings: null } });
    expect((await readIssue(issue.id)).executionWorkspaceSettings).toBeNull();
  });
});
