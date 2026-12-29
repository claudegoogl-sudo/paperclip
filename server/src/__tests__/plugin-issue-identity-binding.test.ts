import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueThreadInteractions,
  issues,
  pluginManagedResources,
  plugins,
  principalPermissionGrants,
  runIdentityContexts,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { withPluginInteractionOrigin } from "../services/plugin-interaction-context.js";
import { heartbeatService } from "../services/heartbeat.js";

const secretResolve = vi.hoisted(() => vi.fn(async (_params: unknown) => "resolved"));
vi.mock("../services/plugin-secrets-handler.js", () => ({
  createPluginSecretsHandler: () => ({ resolve: secretResolve, mintHandle: vi.fn() }),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres plugin issue identity tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const PLUGIN_KEY = "paperclip.identity";
const REFUSED_AGENT = "is neither the invoking agent nor an agent managed by this plugin";

type Services = ReturnType<typeof buildHostServices>;

interface Fixture {
  services: Services;
  pluginId: string;
  companyId: string;
  /** An agent of the company that the plugin has no right to write as. */
  otherAgentId: string;
  managedAgentId: string;
  userId: string;
  /** Wakeable issue assigned to `otherAgentId` with one blocker that is done. */
  issueId: string;
  blockerIssueId: string;
  secondBlockerIssueId: string;
  /** In-progress issue that `otherAgentId` has checked out. */
  checkoutIssueId: string;
  checkoutRunId: string;
}

describeEmbeddedPostgres("plugin issue writes: identity binding", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const disposables: Services[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-identity-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  // Every test seeds its own company and plugin, so no table cleanup is needed.
  afterEach(async () => {
    // Wakeups stay queued (see seedAgent); only wait for in-flight wakeup calls.
    await heartbeatService(db).drainActiveRunExecutions();
    for (const services of disposables.splice(0)) services.dispose();
    secretResolve.mockClear();
  });

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedPlugin() {
    const id = randomUUID();
    const pluginKey = `${PLUGIN_KEY}.${id.slice(0, 8)}`;
    await db.insert(plugins).values({
      id,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Identity",
        description: "Identity fixture",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: [],
        entrypoints: { worker: "./dist/worker.js" },
      },
      status: "ready",
    });
    return { id, pluginKey };
  }

  async function seedCompany() {
    const id = randomUUID();
    await db.insert(companies).values({
      id,
      name: "Identity",
      issuePrefix: `I${id.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return id;
  }

  async function seedAgent(companyId: string, metadata: Record<string, unknown> | null = null) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name: `Agent ${id.slice(0, 8)}`,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: "true" },
      // One running run below keeps every wakeup queued: nothing executes.
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      permissions: {},
      metadata,
    });
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId: id,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: {},
    });
    return id;
  }

  async function manage(pluginId: string, companyId: string, resourceId: string, resourceKind = "agent") {
    await db.insert(pluginManagedResources).values({
      companyId,
      pluginId,
      pluginKey: PLUGIN_KEY,
      resourceKind,
      resourceKey: randomUUID(),
      resourceId,
    });
  }

  async function seed(): Promise<Fixture> {
    const plugin = await seedPlugin();
    const companyId = await seedCompany();
    const otherAgentId = await seedAgent(companyId);
    const managedAgentId = await seedAgent(companyId);
    await manage(plugin.id, companyId, managedAgentId);
    const userId = randomUUID();
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "operator",
    });
    const issueId = randomUUID();
    const blockerIssueId = randomUUID();
    const secondBlockerIssueId = randomUUID();
    const checkoutIssueId = randomUUID();
    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: otherAgentId,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: { issueId: checkoutIssueId },
    });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Target", status: "todo", priority: "medium", assigneeAgentId: otherAgentId },
      { id: blockerIssueId, companyId, title: "Done blocker", status: "done", priority: "medium" },
      { id: secondBlockerIssueId, companyId, title: "Second blocker", status: "done", priority: "medium" },
      {
        id: checkoutIssueId,
        companyId,
        title: "Checked out",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: otherAgentId,
        checkoutRunId,
        executionRunId: checkoutRunId,
      },
    ]);
    await db.insert(issueRelations).values({
      companyId, issueId: blockerIssueId, relatedIssueId: issueId, type: "blocks",
    });
    const services = buildHostServices(db, plugin.id, plugin.pluginKey, {
      forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }),
    } as any, undefined, { heartbeatRuntimeEnv: {} });
    disposables.push(services);
    return {
      services, pluginId: plugin.id, companyId, otherAgentId, managedAgentId, userId,
      issueId, blockerIssueId, secondBlockerIssueId, checkoutIssueId, checkoutRunId,
    };
  }

  /** Everything a plugin issue write can touch in one company. */
  async function snapshot(companyId: string) {
    return {
      issues: await db.select().from(issues).where(eq(issues.companyId, companyId)).orderBy(asc(issues.id)),
      relations: await db.select().from(issueRelations).where(eq(issueRelations.companyId, companyId)),
      comments: await db.select().from(issueComments).where(eq(issueComments.companyId, companyId)),
      interactions: await db.select().from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.companyId, companyId)),
      activity: await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)),
      wakeups: await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)),
      grants: await db.select().from(principalPermissionGrants)
        .where(eq(principalPermissionGrants.companyId, companyId)),
    };
  }

  async function expectRefused(companyId: string, call: () => Promise<unknown>, message: string) {
    const before = await snapshot(companyId);
    await expect(call()).rejects.toThrow(message);
    expect(await snapshot(companyId)).toEqual(before);
  }

  const interaction = {
    kind: "request_confirmation" as const,
    payload: { version: 1 as const, prompt: "Proceed?" },
  };

  const agentWrites: Array<[string, (f: Fixture, agentId: string) => Promise<unknown>]> = [
    ["issues.createComment", (f, agentId) => f.services.issues.createComment({
      companyId: f.companyId, issueId: f.issueId, body: "note", authorAgentId: agentId, wakeAssignee: true,
    })],
    ["issues.createInteraction", (f, agentId) => f.services.issues.createInteraction({
      companyId: f.companyId, issueId: f.issueId, interaction, authorAgentId: agentId,
    })],
    ["issues.create", (f, agentId) => f.services.issues.create({
      companyId: f.companyId, title: "Child", actorAgentId: agentId,
    })],
    ["issues.update", (f, agentId) => f.services.issues.update({
      companyId: f.companyId, issueId: f.issueId, patch: { title: "Renamed", actorAgentId: agentId },
    })],
    ["issues.relations.setBlockedBy", (f, agentId) => f.services.issues.setBlockedBy({
      companyId: f.companyId, issueId: f.issueId, blockedByIssueIds: [f.secondBlockerIssueId], actorAgentId: agentId,
    })],
    ["issues.relations.addBlockers", (f, agentId) => f.services.issues.addBlockers({
      companyId: f.companyId, issueId: f.issueId, blockerIssueIds: [f.secondBlockerIssueId], actorAgentId: agentId,
    })],
    ["issues.relations.removeBlockers", (f, agentId) => f.services.issues.removeBlockers({
      companyId: f.companyId, issueId: f.issueId, blockerIssueIds: [f.blockerIssueId], actorAgentId: agentId,
    })],
    ["issues.assertCheckoutOwner", (f, agentId) => f.services.issues.assertCheckoutOwner({
      companyId: f.companyId, issueId: f.checkoutIssueId, actorAgentId: agentId, actorRunId: f.checkoutRunId,
    })],
    ["issues.requestWakeup", (f, agentId) => f.services.issues.requestWakeup({
      companyId: f.companyId, issueId: f.issueId, actorAgentId: agentId,
    })],
    ["issues.requestWakeups", (f, agentId) => f.services.issues.requestWakeups({
      companyId: f.companyId, issueIds: [f.issueId], actorAgentId: agentId,
    })],
  ];

  const userWrites: Array<[string, (f: Fixture, userId: string) => Promise<unknown>]> = [
    ["issues.create", (f, userId) => f.services.issues.create({
      companyId: f.companyId, title: "Child", actorUserId: userId,
    })],
    ["issues.update", (f, userId) => f.services.issues.update({
      companyId: f.companyId, issueId: f.issueId, patch: { title: "Renamed", actorUserId: userId },
    })],
    ["issues.relations.setBlockedBy", (f, userId) => f.services.issues.setBlockedBy({
      companyId: f.companyId, issueId: f.issueId, blockedByIssueIds: [f.secondBlockerIssueId], actorUserId: userId,
    })],
    ["issues.relations.addBlockers", (f, userId) => f.services.issues.addBlockers({
      companyId: f.companyId, issueId: f.issueId, blockerIssueIds: [f.secondBlockerIssueId], actorUserId: userId,
    })],
    ["issues.relations.removeBlockers", (f, userId) => f.services.issues.removeBlockers({
      companyId: f.companyId, issueId: f.issueId, blockerIssueIds: [f.blockerIssueId], actorUserId: userId,
    })],
    ["issues.requestWakeup", (f, userId) => f.services.issues.requestWakeup({
      companyId: f.companyId, issueId: f.issueId, actorUserId: userId,
    })],
    ["issues.requestWakeups", (f, userId) => f.services.issues.requestWakeups({
      companyId: f.companyId, issueIds: [f.issueId], actorUserId: userId,
    })],
    ["authorization.grants.set", (f, userId) => f.services.authorization.setGrants({
      companyId: f.companyId, principalType: "agent", principalId: f.otherAgentId,
      grants: [{ permissionKey: "tasks:assign" }], grantedByUserId: userId,
    })],
  ];

  it.each(agentWrites)("%s refuses an agent the plugin may not write as", async (_method, write) => {
    const f = await seed();
    await expectRefused(f.companyId, () => write(f, f.otherAgentId), REFUSED_AGENT);
  });

  it.each(userWrites)("%s refuses a user who is not an active company member", async (_method, write) => {
    const f = await seed();
    await expectRefused(f.companyId, () => write(f, randomUUID()), "is not an active human member");
  });

  it.each(userWrites)("%s accepts an active company member", async (_method, write) => {
    const f = await seed();
    await expect(write(f, f.userId)).resolves.toBeDefined();
  });

  it("refuses a viewer on an issue write", async () => {
    const f = await seed();
    const viewerId = randomUUID();
    await db.insert(companyMemberships).values({
      companyId: f.companyId, principalType: "user", principalId: viewerId, status: "active", membershipRole: "viewer",
    });
    await expectRefused(f.companyId, () => f.services.issues.update({
      companyId: f.companyId, issueId: f.issueId, patch: { title: "Renamed", actorUserId: viewerId },
    }), "viewer (read-only) access");
  });

  it("does not take a binding from another plugin, company, resource kind or agent metadata", async () => {
    const f = await seed();
    const otherPlugin = await seedPlugin();
    const otherCompanyId = await seedCompany();
    const foreignAgentId = await seedAgent(otherCompanyId);
    const ofOtherPlugin = await seedAgent(f.companyId);
    await manage(otherPlugin.id, f.companyId, ofOtherPlugin);
    const managedElsewhere = await seedAgent(f.companyId);
    await manage(f.pluginId, otherCompanyId, managedElsewhere);
    const otherKind = await seedAgent(f.companyId);
    await manage(f.pluginId, f.companyId, otherKind, "skill");
    const metadataOnly = await seedAgent(f.companyId, {
      paperclipManagedResource: { pluginKey: PLUGIN_KEY, resourceKind: "agent", resourceKey: "helper" },
    });
    for (const agentId of [foreignAgentId, ofOtherPlugin, managedElsewhere, otherKind, metadataOnly, "not-an-id", ""]) {
      await expectRefused(f.companyId, () => f.services.issues.createComment({
        companyId: f.companyId, issueId: f.issueId, body: "note", authorAgentId: agentId,
      }), REFUSED_AGENT);
    }
  });

  it("does not take the invoking agent of another company", async () => {
    const f = await seed();
    const otherCompanyId = await seedCompany();
    await expectRefused(f.companyId, () =>
      withPluginInteractionOrigin({ companyId: otherCompanyId, agentId: f.otherAgentId }, () =>
        f.services.issues.createComment({
          companyId: f.companyId, issueId: f.issueId, body: "note", authorAgentId: f.otherAgentId,
        })), REFUSED_AGENT);
  });

  it.each(agentWrites)("%s accepts the invoking agent", async (_method, write) => {
    const f = await seed();
    await expect(
      withPluginInteractionOrigin({ companyId: f.companyId, agentId: f.otherAgentId, runId: f.checkoutRunId }, () =>
        write(f, f.otherAgentId)),
    ).resolves.toBeDefined();
  });

  it.each(agentWrites)("%s accepts an agent this plugin manages", async (method, write) => {
    const f = await seed();
    if (method === "issues.assertCheckoutOwner") {
      await db.update(issues).set({ assigneeAgentId: f.managedAgentId }).where(eq(issues.id, f.checkoutIssueId));
      await db.update(heartbeatRuns).set({ agentId: f.managedAgentId }).where(eq(heartbeatRuns.id, f.checkoutRunId));
    }
    await expect(write(f, f.managedAgentId)).resolves.toBeDefined();
  });

  it("writes with no author when the plugin sends no id", async () => {
    const f = await seed();
    const comment = await f.services.issues.createComment({
      companyId: f.companyId, issueId: f.issueId, body: "note",
    });
    expect(comment).toMatchObject({ authorAgentId: null, authorUserId: null });
    const child = await f.services.issues.create({
      companyId: f.companyId, title: "Child", actorAgentId: null, actorUserId: null,
    });
    expect(child).toMatchObject({ createdByAgentId: null, createdByUserId: null });
    await expect(f.services.issues.update({
      companyId: f.companyId, issueId: f.issueId, patch: { status: "in_review" },
    })).resolves.toMatchObject({ status: "in_review" });
    await expect(f.services.issues.createInteraction({
      companyId: f.companyId, issueId: f.issueId, interaction,
    })).resolves.toMatchObject({ createdByAgentId: null });
  });

  it.each([
    "createdByAgentId",
    "createdByUserId",
    "responsibleUserId",
    "companyId",
    "parentId",
    "checkoutRunId",
    "workspaceSelectionActor",
    "companyGuard",
  ])("issues.update refuses the patch field %s", async (field) => {
    const f = await seed();
    await expectRefused(f.companyId, () => f.services.issues.update({
      companyId: f.companyId, issueId: f.issueId, patch: { title: "Renamed", [field]: randomUUID() },
    }), `does not accept these fields: ${field}`);
  });

  it.each([
    "createdByAgentId",
    "createdByUserId",
    "responsibleUserId",
    "actorResponsibleUserId",
    "trustExplicitResponsibleUserId",
    "id",
  ])("issues.create refuses the field %s", async (field) => {
    const f = await seed();
    await expectRefused(f.companyId, () => f.services.issues.create({
      companyId: f.companyId, title: "Child", [field]: f.userId,
    } as any), `does not accept these fields: ${field}`);
  });

  /** A run with an accepted execution identity, as the host creates for real turns. */
  async function seedRunWithIdentity(companyId: string, agentId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", invocationSource: "assignment", contextSnapshot: {},
    });
    const [identity] = await db.insert(runIdentityContexts).values({
      companyId, runId, revision: 1, cause: "steering", correlationId: runId, acceptedAt: new Date(),
    }).returning();
    await db.update(heartbeatRuns).set({ activeIdentityContextId: identity!.id }).where(eq(heartbeatRuns.id, runId));
    return { runId, identityContextId: identity!.id };
  }

  const card = (f: Fixture, extra: Record<string, unknown> = {}) =>
    f.services.issues.createInteraction({
      companyId: f.companyId, issueId: f.issueId, interaction: { ...interaction, ...extra },
    });

  const inRun = <T>(
    f: Fixture, runId: string, call: () => Promise<T>, companyId = f.companyId, agentId = f.otherAgentId,
  ) => withPluginInteractionOrigin({ companyId, agentId, runId }, call);

  const REFUSED_SOURCE_RUN = "sourceRunId must be the run of the current agent invocation";

  it("card: refuses the source run of another run in the same company", async () => {
    const f = await seed();
    const own = await seedRunWithIdentity(f.companyId, f.otherAgentId);
    const other = await seedRunWithIdentity(f.companyId, f.managedAgentId);
    await expectRefused(f.companyId, () =>
      inRun(f, own.runId, () => card(f, { sourceRunId: other.runId })), REFUSED_SOURCE_RUN);
  });

  it("card: refuses any source run outside an agent invocation", async () => {
    const f = await seed();
    const other = await seedRunWithIdentity(f.companyId, f.managedAgentId);
    for (const sourceRunId of [other.runId, f.checkoutRunId, randomUUID(), ""]) {
      await expectRefused(f.companyId, () => card(f, { sourceRunId }), REFUSED_SOURCE_RUN);
    }
    // An agent invocation that names no run is no source either.
    await expectRefused(f.companyId, () => withPluginInteractionOrigin(
      { companyId: f.companyId, agentId: f.otherAgentId },
      () => card(f, { sourceRunId: other.runId }),
    ), REFUSED_SOURCE_RUN);
  });

  it("card: refuses an invocation run that does not belong to the invoking agent", async () => {
    const f = await seed();
    const other = await seedRunWithIdentity(f.companyId, f.managedAgentId);
    for (const runId of [other.runId, randomUUID(), "not-a-run"]) {
      await expectRefused(f.companyId, () =>
        inRun(f, runId, () => card(f, { sourceRunId: runId })), REFUSED_SOURCE_RUN);
    }
  });

  it("card: refuses the source run of an invocation in another company", async () => {
    const f = await seed();
    const otherCompanyId = await seedCompany();
    const foreign = await seedRunWithIdentity(otherCompanyId, await seedAgent(otherCompanyId));
    const local = await seedRunWithIdentity(f.companyId, f.otherAgentId);
    // The second run belongs to this company: only the invocation company differs.
    for (const { runId } of [foreign, local]) {
      await expectRefused(f.companyId, () =>
        inRun(f, runId, () => card(f, { sourceRunId: runId }), otherCompanyId), REFUSED_SOURCE_RUN);
    }
  });

  it("card: does not return an existing card for a refused source run", async () => {
    const f = await seed();
    const own = await seedRunWithIdentity(f.companyId, f.otherAgentId);
    const other = await seedRunWithIdentity(f.companyId, f.managedAgentId);
    const request = { sourceRunId: other.runId, idempotencyKey: `card:${randomUUID()}` };
    const asOwner = () => inRun(f, other.runId, () => card(f, request), f.companyId, f.managedAgentId);
    const existing = await asOwner();
    await expectRefused(f.companyId, () => inRun(f, own.runId, () => card(f, request)), REFUSED_SOURCE_RUN);
    await expectRefused(f.companyId, () => card(f, request), REFUSED_SOURCE_RUN);
    // The run that owns the card can still replay it.
    await expect(asOwner()).resolves.toMatchObject({ id: existing.id });
  });

  const serverOnlyPayloads: Array<[string, unknown]> = [
    ["toolAction", {
      version: 1,
      actionRequestId: randomUUID(),
      invocationId: randomUUID(),
      toolName: "tool",
      toolDisplayName: "Tool",
      connectionId: null,
      applicationId: null,
      appDisplayName: null,
      risk: "write",
      previewMarkdown: "preview",
      argumentsSummaryJson: "{}",
      argumentsHash: "hash",
      expiresAt: null,
    }],
    ["secretProposal", {
      version: 1,
      proposalId: randomUUID(),
      sourceSecretLabel: "label",
      configPath: "env.TOKEN",
      targetAgentId: randomUUID(),
      targetAgentName: "Agent",
      justification: "why",
      expiresAt: "2030-01-01T00:00:00Z",
    }],
  ];

  it.each(serverOnlyPayloads)("card: refuses the server-owned payload field %s", async (field, value) => {
    const f = await seed();
    const message = `A plugin cannot set interaction.payload.${field}`;
    for (const fieldValue of [value, null, false]) {
      await expectRefused(f.companyId, () =>
        card(f, { payload: { ...interaction.payload, [field]: fieldValue } }), message);
    }
    // Any kind, not only the one whose schema knows the field.
    await expectRefused(f.companyId, () => card(f, {
      kind: "suggest_tasks",
      payload: { version: 1, tasks: [{ clientKey: "a", title: "Task" }], [field]: value },
    }), message);
  });

  it("card: stores the source run of the invocation and its identity", async () => {
    const f = await seed();
    const own = await seedRunWithIdentity(f.companyId, f.otherAgentId);
    const created = await inRun(f, own.runId, () => card(f, { sourceRunId: own.runId }));
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, created.id));
    expect(row).toMatchObject({ sourceRunId: own.runId, sourceIdentityContextId: own.identityContextId });
  });

  it("card: carries no source identity without a source run", async () => {
    const f = await seed();
    const own = await seedRunWithIdentity(f.companyId, f.otherAgentId);
    for (const create of [
      () => card(f),
      () => card(f, { sourceRunId: null }),
      () => inRun(f, own.runId, () => card(f)),
    ]) {
      const created = await create();
      const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, created.id));
      expect(row).toMatchObject({ sourceRunId: null, sourceIdentityContextId: null });
    }
  });

  it("forwards only the protocol fields to service secret resolution", async () => {
    const f = await seed();
    await f.services.secrets.resolveService({
      secretRef: randomUUID(),
      configPath: "token",
      runId: "service-run",
      companyId: f.companyId,
      actorType: "user",
      actorId: f.userId,
      issueId: f.issueId,
      heartbeatRunId: f.checkoutRunId,
    } as any);
    expect(secretResolve).toHaveBeenCalledTimes(1);
    expect(Object.keys(secretResolve.mock.calls[0]![0] as object).sort()).toEqual(
      ["configPath", "runId", "secretRef"],
    );
  });

  it("does not forward worker-supplied audit attribution to secret resolution", async () => {
    const f = await seed();
    await f.services.secrets.resolve({
      companyId: f.companyId,
      secretRef: randomUUID(),
      configPath: "token",
      actorType: "user",
      actorId: f.userId,
      issueId: f.issueId,
      heartbeatRunId: f.checkoutRunId,
    } as any);
    expect(secretResolve).toHaveBeenCalledTimes(1);
    expect(Object.keys(secretResolve.mock.calls[0]![0] as object).sort()).toEqual(
      ["companyId", "configPath", "runId", "secretRef"],
    );
  });
});
