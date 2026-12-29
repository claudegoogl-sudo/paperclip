import { describe, expect, it } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";

import { createTestHarness, type TestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1, PluginAccessMember, PluginCapability } from "../src/types.js";

// The harness must refuse the same ids and fields as the host
// (server/src/services/plugin-host-services.ts, PR #794).

const COMPANY = "company-1";
const OTHER_COMPANY = "company-2";
const MANAGED = "agent-managed";
const FOREIGN = "agent-foreign";
const HUMAN_CAPABILITY = "issue.comments.create_human_attributed";
const AGENT_REFUSED = /is neither the invoking agent nor an agent managed by this plugin in this company/;

const capabilities: PluginCapability[] = [
  "issues.read",
  "issues.create",
  "issues.update",
  "issues.checkout",
  "issues.wakeup",
  "issue.comments.read",
  "issue.comments.create",
  HUMAN_CAPABILITY,
  "issue.interactions.create",
  "issue.interactions.read",
  "issue.relations.read",
  "issue.relations.write",
  "authorization.grants.read",
  "authorization.grants.write",
  "agents.managed",
  "agent.tools.register",
  "connectors.provide",
  "events.subscribe",
  "events.emit",
  "jobs.schedule",
];

const manifest = {
  id: "paperclip.test-identity",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Test Identity",
  description: "Test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities,
  agents: [{ agentKey: "helper", displayName: "Helper" }],
  entrypoints: { worker: "./worker.js" },
} satisfies PaperclipPluginManifestV1;

function agent(id: string, companyId: string, pluginKey?: string): Agent {
  return {
    id,
    companyId,
    name: id,
    status: "idle",
    metadata: pluginKey
      ? { paperclipManagedResource: { pluginKey, resourceKind: "agent", resourceKey: "helper" } }
      : null,
  } as unknown as Agent;
}

function member(userId: string, patch: Partial<PluginAccessMember> = {}): PluginAccessMember {
  return {
    id: `member-${userId}`,
    companyId: COMPANY,
    principalType: "user",
    principalId: userId,
    status: "active",
    membershipRole: "member",
    ...patch,
  } as PluginAccessMember;
}

function setup(options: { capabilities?: PluginCapability[]; assignee?: string } = {}) {
  const harness = createTestHarness({ manifest, capabilities: options.capabilities });
  const issue = (id: string) => ({
    id,
    companyId: COMPANY,
    title: id,
    status: "in_progress",
    assigneeAgentId: options.assignee ?? MANAGED,
    checkoutRunId: null,
  }) as unknown as Issue;
  harness.seed({
    issues: [issue("issue-1"), { ...issue("blocker-1"), status: "done" }],
    agents: [
      agent(MANAGED, COMPANY, manifest.id),
      agent(FOREIGN, COMPANY),
      agent("agent-other-plugin", COMPANY, "paperclip.other"),
      agent("agent-managed-elsewhere", OTHER_COMPANY, manifest.id),
    ],
    accessMembers: [
      member("user-1"),
      member("user-viewer", { membershipRole: "viewer" }),
      member("user-inactive", { status: "suspended" }),
      member("user-elsewhere", { companyId: OTHER_COMPANY }),
    ],
  });
  return harness;
}

type Call = (harness: TestHarness, id: string) => Promise<unknown>;

const question = { kind: "request_confirmation" as const, payload: { version: 1 as const, prompt: "Go?" } };

const agentIdCalls: Array<[string, Call]> = [
  ["createComment", (h, id) => h.ctx.issues.createComment("issue-1", "hi", COMPANY, { authorAgentId: id })],
  ["createInteraction", (h, id) => h.ctx.issues.createInteraction("issue-1", question, COMPANY, { authorAgentId: id })],
  ["requestConfirmation", (h, id) => h.ctx.issues.requestConfirmation("issue-1", question, COMPANY, { authorAgentId: id })],
  ["create", (h, id) => h.ctx.issues.create({ companyId: COMPANY, title: "new", actor: { actorAgentId: id } })],
  ["update", (h, id) => h.ctx.issues.update("issue-1", { title: "changed" }, COMPANY, { actorAgentId: id })],
  ["setBlockedBy", (h, id) => h.ctx.issues.relations.setBlockedBy("issue-1", ["blocker-1"], COMPANY, { actorAgentId: id })],
  ["addBlockers", (h, id) => h.ctx.issues.relations.addBlockers("issue-1", ["blocker-1"], COMPANY, { actorAgentId: id })],
  ["removeBlockers", (h, id) => h.ctx.issues.relations.removeBlockers("issue-1", ["blocker-1"], COMPANY, { actorAgentId: id })],
  ["assertCheckoutOwner", (h, id) =>
    h.ctx.issues.assertCheckoutOwner({ issueId: "issue-1", companyId: COMPANY, actorAgentId: id, actorRunId: "run-1" })],
  ["requestWakeup", (h, id) => h.ctx.issues.requestWakeup("issue-1", COMPANY, { actorAgentId: id })],
  ["requestWakeups", (h, id) => h.ctx.issues.requestWakeups(["issue-1"], COMPANY, { actorAgentId: id })],
];

const userIdCalls: Array<[string, Call]> = [
  ["createComment", (h, id) => h.ctx.issues.createComment("issue-1", "hi", COMPANY, { actorUserId: id })],
  ["create", (h, id) => h.ctx.issues.create({ companyId: COMPANY, title: "new", actor: { actorUserId: id } })],
  ["update", (h, id) => h.ctx.issues.update("issue-1", { title: "changed" }, COMPANY, { actorUserId: id })],
  ["setBlockedBy", (h, id) => h.ctx.issues.relations.setBlockedBy("issue-1", ["blocker-1"], COMPANY, { actorUserId: id })],
  ["addBlockers", (h, id) => h.ctx.issues.relations.addBlockers("issue-1", ["blocker-1"], COMPANY, { actorUserId: id })],
  ["removeBlockers", (h, id) => h.ctx.issues.relations.removeBlockers("issue-1", ["blocker-1"], COMPANY, { actorUserId: id })],
  ["requestWakeup", (h, id) => h.ctx.issues.requestWakeup("issue-1", COMPANY, { actorUserId: id })],
  ["requestWakeups", (h, id) => h.ctx.issues.requestWakeups(["issue-1"], COMPANY, { actorUserId: id })],
  ["authorization.grants.set", (h, id) =>
    h.ctx.authorization.grants.set({
      companyId: COMPANY,
      principalType: "agent",
      principalId: MANAGED,
      grants: [{ permissionKey: "tasks:assign" }],
      grantedByUserId: id,
    })],
];

async function snapshot(harness: TestHarness) {
  return structuredClone({
    issues: await harness.ctx.issues.list({ companyId: COMPANY }),
    comments: await harness.ctx.issues.listComments("issue-1", COMPANY),
    interactions: await harness.ctx.issues.listInteractions("issue-1", COMPANY),
    relations: await harness.ctx.issues.relations.get("issue-1", COMPANY),
    grants: await harness.ctx.authorization.grants.list({ companyId: COMPANY }),
  });
}

describe("createTestHarness agent ids", () => {
  it.each(agentIdCalls)("%s refuses an unmanaged agent and writes nothing", async (_name, call) => {
    // The foreign agent is the assignee, so no other check can refuse the call.
    const harness = setup({ assignee: FOREIGN });
    const before = await snapshot(harness);
    await expect(call(harness, FOREIGN)).rejects.toThrow(AGENT_REFUSED);
    expect(await snapshot(harness)).toEqual(before);
  });

  it.each(agentIdCalls)("%s accepts a managed agent", async (_name, call) => {
    await expect(call(setup(), MANAGED)).resolves.toBeDefined();
  });

  it.each([
    ["managed by another plugin", "agent-other-plugin"],
    ["managed in another company", "agent-managed-elsewhere"],
    ["unknown", "agent-unknown"],
    ["an empty string", ""],
  ])("refuses an agent that is %s", async (_name, agentId) => {
    await expect(
      setup().ctx.issues.createComment("issue-1", "hi", COMPANY, { authorAgentId: agentId }),
    ).rejects.toThrow(AGENT_REFUSED);
  });

  it("accepts an agent after managed.reconcile", async () => {
    const harness = createTestHarness({ manifest });
    const { agentId } = await harness.ctx.agents.managed.reconcile("helper", COMPANY);
    const issue = await harness.ctx.issues.create({ companyId: COMPANY, title: "t" });
    await expect(
      harness.ctx.issues.createComment(issue.id, "hi", COMPANY, { authorAgentId: agentId! }),
    ).resolves.toMatchObject({ authorAgentId: agentId });
  });
});

describe("createTestHarness invoking agent", () => {
  const comment = (harness: TestHarness, authorAgentId: string) =>
    harness.ctx.issues.createComment("issue-1", "hi", COMPANY, { authorAgentId });
  const runCtx = { agentId: FOREIGN, companyId: COMPANY };

  it("accepts the agent of a tool call", async () => {
    const harness = setup();
    harness.ctx.tools.register("write", {} as never, async () => {
      await comment(harness, FOREIGN);
      return { content: "ok" };
    });
    await expect(harness.executeTool("write", {}, runCtx)).resolves.toEqual({ content: "ok" });
    // The identity ends with the call.
    await expect(comment(harness, FOREIGN)).rejects.toThrow(AGENT_REFUSED);
  });

  it("accepts the agent of a connector tool call", async () => {
    const harness = setup();
    harness.ctx.connectors.register("app", "write", async () => {
      await comment(harness, FOREIGN);
      return { content: "ok" };
    });
    await expect(harness.executeConnectorTool("app", "write", {}, {}, runCtx)).resolves.toEqual({ content: "ok" });
  });

  it("accepts the agent actor of performAction, not another actor type", async () => {
    const harness = setup();
    harness.ctx.actions.register("write", async () => comment(harness, FOREIGN));
    const run = (type: "agent" | "user") =>
      harness.performAction("write", {}, { companyId: COMPANY, actor: { type, agentId: FOREIGN } });
    await expect(run("agent")).resolves.toMatchObject({ authorAgentId: FOREIGN });
    await expect(run("user")).rejects.toThrow(AGENT_REFUSED);
  });

  it("refuses the invoking agent of another company", async () => {
    const harness = setup();
    harness.ctx.tools.register("write", {} as never, async () => {
      await comment(harness, FOREIGN);
      return { content: "ok" };
    });
    await expect(
      harness.executeTool("write", {}, { agentId: FOREIGN, companyId: OTHER_COMPANY }),
    ).rejects.toThrow(AGENT_REFUSED);
  });

  it("refuses the identity in work that outlives the handler", async () => {
    const harness = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let late!: Promise<unknown>;
    harness.ctx.tools.register("write", {} as never, async () => {
      late = gate.then(() => comment(harness, FOREIGN));
      return { content: "ok" };
    });
    await harness.executeTool("write", {}, runCtx);
    release();
    await expect(late).rejects.toThrow(AGENT_REFUSED);
  });

  it("gives events, jobs, data handlers and tool listers no invoking agent, also inside a tool call", async () => {
    const harness = setup();
    const refused: string[] = [];
    const attempt = async (name: string) => {
      await comment(harness, FOREIGN).catch(() => refused.push(name));
    };
    harness.ctx.events.on(`plugin.${manifest.id}.ping`, async () => attempt("event"));
    harness.ctx.jobs.register("job", async () => attempt("job"));
    harness.ctx.data.register("data", async () => attempt("data"));
    harness.ctx.connectors.listTools("app", async () => {
      await attempt("tool-list");
      return [];
    });
    harness.ctx.tools.register("nested", {} as never, async () => {
      await harness.ctx.events.emit("ping", COMPANY, {});
      await harness.runJob("job");
      await harness.getData("data");
      await harness.listConnectorTools("app");
      return { content: "ok" };
    });
    await harness.executeTool("nested", {}, runCtx);
    expect(refused).toEqual(["event", "job", "data", "tool-list"]);
  });
});

describe("createTestHarness user ids", () => {
  it.each(userIdCalls)("%s requires the human attribution capability", async (_name, call) => {
    const harness = setup({ capabilities: capabilities.filter((entry) => entry !== HUMAN_CAPABILITY) });
    const before = await snapshot(harness);
    await expect(call(harness, "user-1")).rejects.toThrow(HUMAN_CAPABILITY);
    expect(await snapshot(harness)).toEqual(before);
  });

  it.each(userIdCalls)("%s refuses a user without write access and writes nothing", async (_name, call) => {
    const harness = setup();
    const before = await snapshot(harness);
    await expect(call(harness, "user-unknown")).rejects.toThrow("not an active human member");
    await expect(call(harness, "user-inactive")).rejects.toThrow("not an active human member");
    await expect(call(harness, "user-elsewhere")).rejects.toThrow("not an active human member");
    await expect(call(harness, "user-viewer")).rejects.toThrow("viewer (read-only)");
    await expect(call(harness, "")).rejects.toThrow("non-empty string");
    expect(await snapshot(harness)).toEqual(before);
  });

  it.each(userIdCalls)("%s accepts an active member", async (_name, call) => {
    await expect(call(setup(), "user-1")).resolves.toBeDefined();
  });

  it("needs no capability when the ids are null or absent", async () => {
    const harness = setup({ capabilities: capabilities.filter((entry) => entry !== HUMAN_CAPABILITY) });
    await expect(
      harness.ctx.issues.update("issue-1", { title: "x" }, COMPANY, { actorUserId: null, actorAgentId: null }),
    ).resolves.toMatchObject({ title: "x" });
    await expect(harness.ctx.issues.create({ companyId: COMPANY, title: "y" })).resolves.toBeDefined();
  });
});

describe("createTestHarness issue field lists", () => {
  it.each([
    ["a column outside the patch type", { createdByUserId: "user-1" }],
    ["a null value", { hiddenAt: null }],
  ])("update refuses %s and writes nothing", async (_name, extra) => {
    const harness = setup();
    const before = await snapshot(harness);
    await expect(
      harness.ctx.issues.update("issue-1", { title: "changed", ...extra } as never, COMPANY),
    ).rejects.toThrow(`Plugin issues.update does not accept these fields: ${Object.keys(extra)[0]}`);
    expect(await snapshot(harness)).toEqual(before);
  });

  it("update ignores undefined keys and actor keys inside the patch, as the worker SDK does", async () => {
    const harness = setup();
    const [before] = (await snapshot(harness)).issues.filter((issue) => issue.id === "issue-1");
    const updated = await harness.ctx.issues.update(
      "issue-1",
      {
        title: "changed",
        status: undefined,
        assigneeAgentId: undefined,
        hiddenAt: undefined,
        actorAgentId: FOREIGN,
      } as never,
      COMPANY,
    );
    expect(updated).toMatchObject({ title: "changed", status: before.status, assigneeAgentId: before.assigneeAgentId });
    expect(updated).not.toHaveProperty("hiddenAt");
    expect(updated).not.toHaveProperty("actorAgentId");
    await expect(harness.ctx.issues.get("issue-1", COMPANY)).resolves.toEqual(updated);
  });

  it("create drops fields the worker SDK does not send", async () => {
    const issue = await setup().ctx.issues.create({
      companyId: COMPANY,
      title: "new",
      createdByUserId: "user-1",
      responsibleUserId: "user-1",
    } as never);
    expect(issue).toMatchObject({ createdByUserId: null, responsibleUserId: null });
  });
});
