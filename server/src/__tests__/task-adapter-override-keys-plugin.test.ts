import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping task adapter override plugin tests: ${support.reason}`);

const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as any;

describePostgres("task adapter override keys use an allow-list: plugin host", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-task-adapter-override-plugin-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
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

  it("refuses other keys on create", async () => {
    const before = (await companyIssues()).length;
    await expect(services().issues.create({
      companyId, title: "Plugin task", assigneeAgentId: agentId,
      assigneeAdapterOverrides: { adapterConfig: { command: "value-marker" } },
    })).rejects.toThrow("assigneeAdapterOverrides.adapterConfig.command");
    expect(await companyIssues()).toHaveLength(before);
  });

  it("accepts a model-only override on create", async () => {
    const issue = await services().issues.create({
      companyId, title: "Plugin task", assigneeAdapterOverrides: { adapterConfig: { model: "task-model" } },
    });
    const [stored] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(stored!.assigneeAdapterOverrides).toEqual({ adapterConfig: { model: "task-model" } });
  });

  it("does not let an update set the field", async () => {
    const issue = await services().issues.create({
      companyId, title: "Plugin task", assigneeAdapterOverrides: { adapterConfig: { model: "task-model" } },
    });
    for (const adapterConfig of [{ env: { TASK_VALUE: "value-marker" } }, { effort: "high" }]) {
      // The SDK patch type does not have this field. A worker can still send it.
      const patch = { title: "Changed", assigneeAdapterOverrides: { adapterConfig } } as Record<string, unknown>;
      await expect(services().issues.update({ issueId: issue.id, companyId, patch }))
        .rejects.toThrow("does not accept these fields: assigneeAdapterOverrides");
    }
    const [stored] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(stored).toMatchObject({ title: "Plugin task", assigneeAdapterOverrides: { adapterConfig: { model: "task-model" } } });
  });
});
