import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginWorkerUnavailableError } from "../services/plugin-worker-unavailable-error.js";

// Production middleware always stamps `source`; fixtures that hand-build an
// actor without one must get the provenance the middleware would have set,
// because getActorInfo now denies an unset source.
function withActorSource<T extends Record<string, any>>(actor: T): T {
  if (actor.source) return actor;
  return { ...actor, source: actor.type === "agent" ? "agent_key" : "local_implicit" };
}

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  getByKey: vi.fn(),
  getConfig: vi.fn(),
  upsertConfig: vi.fn(),
  getCompanySettings: vi.fn(),
  upsertCompanySettings: vi.fn(),
  getCompanyConfigOverride: vi.fn(),
  upsertCompanyConfigOverride: vi.fn(),
  deleteCompanyConfigOverride: vi.fn(),
}));

const mockLifecycle = vi.hoisted(() => ({
  load: vi.fn(),
  upgrade: vi.fn(),
  unload: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  getById: vi.fn(),
  syncSecretRefsForTarget: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecretService,
}));

vi.mock("../services/plugin-lifecycle.js", () => ({
  pluginLifecycleManager: () => mockLifecycle,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(),
}));

vi.mock("../services/live-events.js", () => ({
  publishGlobalLiveEvent: vi.fn(),
}));

async function createApp(
  actor: Record<string, unknown>,
  loaderOverrides: Record<string, unknown> = {},
  routeOverrides: {
    db?: unknown;
    jobDeps?: unknown;
    toolDeps?: unknown;
    bridgeDeps?: unknown;
    toolGatewayDeps?: unknown;
    captureJsonContext?: (context: unknown, body: unknown) => void;
  } = {},
) {
  const [{ pluginRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/plugins.js"),
    import("../middleware/index.js"),
  ]);

  const loader = {
    installPlugin: vi.fn(),
    ...loaderOverrides,
  };

  const app = express();
  app.use(express.json());
  if (routeOverrides.captureJsonContext) {
    app.use((_req, res, next) => {
      const originalJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        routeOverrides.captureJsonContext?.((res as any).__errorContext, body);
        return originalJson(body);
      }) as typeof res.json;
      next();
    });
  }
  app.use((req, _res, next) => {
    req.actor = withActorSource(actor as any) as typeof req.actor;
    next();
  });
  app.use("/api", pluginRoutes(
    (routeOverrides.db ?? {}) as never,
    loader as never,
    routeOverrides.jobDeps as never,
    undefined,
    routeOverrides.toolDeps as never,
    routeOverrides.bridgeDeps as never,
    routeOverrides.toolGatewayDeps as never,
  ));
  app.use(errorHandler);

  return { app, loader };
}

function createSelectQueueDb(rows: Array<Array<Record<string, unknown>>>) {
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve(rows.shift() ?? [])),
        })),
      })),
    })),
  };
}

const companyA = "22222222-2222-4222-8222-222222222222";
const companyB = "33333333-3333-4333-8333-333333333333";
const agentA = "44444444-4444-4444-8444-444444444444";
const runA = "55555555-5555-4555-8555-555555555555";
const projectA = "66666666-6666-4666-8666-666666666666";
const issueA = "88888888-8888-4888-8888-888888888888";
const pluginId = "11111111-1111-4111-8111-111111111111";
const secretId = "77777777-7777-4777-8777-777777777777";

function boardActor(overrides: Record<string, unknown> = {}) {
  return {
    type: "board",
    userId: "user-1",
    source: "session",
    isInstanceAdmin: false,
    companyIds: [companyA],
    ...overrides,
  };
}

function agentActor(overrides: Record<string, unknown> = {}) {
  return {
    type: "agent",
    agentId: agentA,
    companyId: companyA,
    runId: runA,
    source: "agent_jwt",
    ...overrides,
  };
}

function readyPlugin() {
  mockRegistry.getById.mockResolvedValue({
    id: pluginId,
    pluginKey: "paperclip.example",
    version: "1.0.0",
    status: "ready",
  });
}

describe("plugin install and upgrade authz", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists bundled monorepo plugin packages", async () => {
    const { app } = await createApp(boardActor());

    const res = await request(app).get("/api/plugins/examples");

    expect(res.status).toBe(200);
    const packageNames = res.body.map((plugin: { packageName: string }) => plugin.packageName);
    const byPackageName = new Map<string, { experimental: boolean; hasBuiltEntrypoints: boolean }>(
      res.body.map((plugin: { packageName: string; experimental: boolean; hasBuiltEntrypoints: boolean }) => [plugin.packageName, plugin]),
    );
    expect(packageNames).toContain("@paperclipai/plugin-workspace-diff");
    expect(packageNames).toContain("@paperclipai/plugin-llm-wiki");
    expect(packageNames).toContain("@paperclipai/plugin-modal");
    expect(packageNames).toContain("@paperclipai/plugin-authoring-smoke-example");
    expect(packageNames).not.toContain("@paperclipai/plugin-sdk");
    expect(byPackageName.get("@paperclipai/plugin-workspace-diff")?.experimental).toBe(true);
    expect(byPackageName.get("@paperclipai/plugin-llm-wiki")?.experimental).toBe(true);
    expect(byPackageName.get("@paperclipai/plugin-modal")?.experimental).toBe(true);
    expect(byPackageName.get("@paperclipai/plugin-authoring-smoke-example")?.experimental).toBe(false);
    expect(typeof byPackageName.get("@paperclipai/plugin-workspace-diff")?.hasBuiltEntrypoints).toBe("boolean");
  }, 20_000);

  it("rejects plugin installation for non-admin board users", async () => {
    const { app, loader } = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const res = await request(app)
      .post("/api/plugins/install")
      .send({ packageName: "paperclip-plugin-example" });

    expect(res.status).toBe(403);
    expect(loader.installPlugin).not.toHaveBeenCalled();
  }, 20_000);

  it("allows instance admins to install plugins", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    const pluginKey = "paperclip.example";
    const discovered = {
      manifest: {
        id: pluginKey,
      },
    };

    mockRegistry.getByKey.mockResolvedValue({
      id: pluginId,
      pluginKey,
      packageName: "paperclip-plugin-example",
      version: "1.0.0",
    });
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey,
      packageName: "paperclip-plugin-example",
      version: "1.0.0",
    });
    mockLifecycle.load.mockResolvedValue(undefined);

    const { app, loader } = await createApp(
      {
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: true,
        companyIds: [],
      },
      { installPlugin: vi.fn().mockResolvedValue(discovered) },
    );

    const res = await request(app)
      .post("/api/plugins/install")
      .send({ packageName: "paperclip-plugin-example" });

    expect(res.status).toBe(200);
    expect(loader.installPlugin).toHaveBeenCalledWith({
      packageName: "paperclip-plugin-example",
      version: undefined,
    });
    expect(mockLifecycle.load).toHaveBeenCalledWith(pluginId);
  }, 20_000);

  it("does not load a capability-parked install and reports capabilities + approvalId", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    const pluginKey = "paperclip.example";
    mockRegistry.getByKey.mockResolvedValue({
      id: pluginId,
      pluginKey,
      packageName: "paperclip-plugin-example",
      version: "1.0.0",
    });
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey,
      packageName: "paperclip-plugin-example",
      version: "1.0.0",
      status: "upgrade_pending",
    });
    mockLifecycle.load.mockResolvedValue(undefined);
    const { logActivity } = await import("../services/activity-log.js");
    vi.mocked(logActivity).mockClear();

    const { app } = await createApp(
      { type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true, companyIds: ["company-1"] },
      {
        installPlugin: vi.fn().mockResolvedValue({
          manifest: { id: pluginKey },
          installStatus: "upgrade_pending",
          approvalId: "approval-9",
          capabilities: ["issues.read", "issues.create"],
          addedCapabilities: ["issues.create"],
        }),
      },
    );

    const res = await request(app)
      .post("/api/plugins/install")
      .send({ packageName: "paperclip-plugin-example" });

    expect(res.status).toBe(200);
    expect(mockLifecycle.load).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({
      status: "upgrade_pending",
      approvalId: "approval-9",
      capabilities: ["issues.read", "issues.create"],
      addedCapabilities: ["issues.create"],
    });
    expect(vi.mocked(logActivity)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "plugin.installed",
        details: expect.objectContaining({
          capabilities: ["issues.read", "issues.create"],
          approvalId: "approval-9",
        }),
      }),
    );
  }, 20_000);

  it("rejects plugin upgrades for non-admin board users", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    const { app } = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/upgrade`)
      .send({});

    expect(res.status).toBe(403);
    expect(mockRegistry.getById).not.toHaveBeenCalled();
    expect(mockLifecycle.upgrade).not.toHaveBeenCalled();
  }, 20_000);

  it.each([
    ["delete", "delete", "/api/plugins/11111111-1111-4111-8111-111111111111", undefined],
    ["enable", "post", "/api/plugins/11111111-1111-4111-8111-111111111111/enable", {}],
    ["disable", "post", "/api/plugins/11111111-1111-4111-8111-111111111111/disable", {}],
    ["config", "post", "/api/plugins/11111111-1111-4111-8111-111111111111/config", { configJson: {} }],
  ] as const)("rejects plugin %s for non-admin board users", async (_name, method, path, body) => {
    const { app } = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const req = method === "delete" ? request(app).delete(path) : request(app).post(path).send(body);
    const res = await req;

    expect(res.status).toBe(403);
    expect(mockRegistry.getById).not.toHaveBeenCalled();
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
    expect(mockLifecycle.unload).not.toHaveBeenCalled();
    expect(mockLifecycle.enable).not.toHaveBeenCalled();
    expect(mockLifecycle.disable).not.toHaveBeenCalled();
  }, 20_000);

  // The instance-global GET config read must require instance admin, matching
  // its write sibling. Before the fix it was gated on mere org membership
  // (assertBoardOrgAccess), so a single-company board member could read the
  // whole instance-wide config_json — including other tenants' routing/policy
  // metadata (messenger topicMap/supergroupId, vault companyPolicies) keyed by
  // every company UUID. That is a broken object-property-level authorization /
  // excess-data-exposure disclosure (OWASP API3). This test fails (200 + config
  // body leaked) on the pre-fix code and passes (403, no read) after.
  it("rejects instance-global plugin config reads for non-admin board org members (cross-tenant config disclosure)", async () => {
    // Plugin is installed and ready, so the pre-fix code path reaches the
    // config read and would return the instance-global config with 200 —
    // demonstrating the actual leak, not just a 404.
    readyPlugin();
    mockRegistry.getConfig.mockResolvedValue({
      pluginId,
      // Cross-tenant routing metadata that must not reach a company-A member.
      configJson: {
        supergroupId: "-1002000000000",
        topicMap: {
          [companyA]: 11,
          [companyB]: 22,
        },
      },
    });

    // Board org member of company A only — not an instance admin. Under the
    // pre-fix `assertBoardOrgAccess` gate this passes (member of ≥1 company)
    // and the caller receives company B's topic mapping.
    const { app } = await createApp(boardActor({ companyIds: [companyA] }));

    const res = await request(app).get(`/api/plugins/${pluginId}/config`);

    expect(res.status).toBe(403);
    // The handler must reject before any config read; nothing leaks.
    expect(mockRegistry.getConfig).not.toHaveBeenCalled();
    // Belt and suspenders: company B's UUID must never appear in the response.
    expect(JSON.stringify(res.body ?? {})).not.toContain(companyB);
  }, 20_000);

  it("allows instance admins to read the plugin config (company-scoped selection post-0164)", async () => {
    readyPlugin();
    const configRecord = {
      pluginId,
      configJson: { supergroupId: "-1002000000000", topicMap: { [companyA]: 11 } },
    };
    mockRegistry.getConfig.mockResolvedValue(configRecord);

    const { app } = await createApp(
      boardActor({ userId: "admin-1", isInstanceAdmin: true, companyIds: [companyA] }),
    );

    // Post-0164 the plugin config store is company-scoped: the caller picks the
    // company row explicitly and the instance-admin read gate stays in front of it.
    const res = await request(app).get(`/api/plugins/${pluginId}/config?companyId=${companyA}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject(configRecord);
    expect(mockRegistry.getConfig).toHaveBeenCalledWith(pluginId, companyA);
  }, 20_000);

  it("resolves plugin keys without probing the UUID id column for core plugin actions", async () => {
    const pluginKey = "paperclipqa.hello-plugin";
    const plugin = {
      id: pluginId,
      pluginKey,
      version: "1.0.0",
      status: "ready",
    };
    mockRegistry.getById.mockImplementation(() => {
      throw new Error("getById should not be called for plugin keys");
    });
    mockRegistry.getByKey.mockResolvedValue(plugin);
    mockLifecycle.unload.mockResolvedValue(plugin);
    mockLifecycle.enable.mockResolvedValue(plugin);
    mockLifecycle.disable.mockResolvedValue(plugin);

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyA],
    });

    const inspectRes = await request(app).get(`/api/plugins/${pluginKey}`);
    const disableRes = await request(app).post(`/api/plugins/${pluginKey}/disable`).send({});
    const enableRes = await request(app).post(`/api/plugins/${pluginKey}/enable`).send({});
    const uninstallRes = await request(app).delete(`/api/plugins/${pluginKey}?purge=true`);

    expect(inspectRes.status).toBe(200);
    expect(disableRes.status).toBe(200);
    expect(enableRes.status).toBe(200);
    expect(uninstallRes.status).toBe(200);
    expect(mockRegistry.getById).not.toHaveBeenCalled();
    expect(mockRegistry.getByKey).toHaveBeenCalledWith(pluginKey);
    expect(mockLifecycle.disable).toHaveBeenCalledWith(pluginId, undefined);
    expect(mockLifecycle.enable).toHaveBeenCalledWith(pluginId);
    expect(mockLifecycle.unload).toHaveBeenCalledWith(pluginId, true);
  }, 20_000);

  it("allows instance admins to save company-scoped secret refs and sync plugin bindings", async () => {
    readyPlugin();
    const configJson = {
      apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
    };
    mockSecretService.getById.mockResolvedValue({ id: secretId, companyId: companyA, status: "active" });
    mockSecretService.syncSecretRefsForTarget.mockResolvedValue([]);
    mockRegistry.upsertConfig.mockResolvedValue({ id: "config-1", pluginId, companyId: companyA, configJson });

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyA],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({ companyId: companyA, configJson });

    expect(res.status).toBe(200);
    expect(mockSecretService.getById).toHaveBeenCalledWith(secretId);
    expect(mockSecretService.syncSecretRefsForTarget).toHaveBeenCalledWith(
      companyA,
      { targetType: "plugin", targetId: pluginId },
      [expect.objectContaining({ secretId, configPath: "apiKeyRef", versionSelector: "latest" })],
      { replaceAll: true },
    );
    expect(mockRegistry.upsertConfig).toHaveBeenCalledWith(pluginId, companyA, {
      companyId: companyA,
      configJson,
    });
  }, 20_000);

  it("rejects plugin config saves that reference another company's secret before syncing bindings", async () => {
    readyPlugin();
    mockSecretService.getById.mockResolvedValue({ id: secretId, companyId: companyB, status: "active" });
    mockSecretService.syncSecretRefsForTarget.mockResolvedValue([]);

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyA],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({
        companyId: companyA,
        configJson: {
          apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
        },
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/outside the selected company/i);
    expect(mockSecretService.syncSecretRefsForTarget).not.toHaveBeenCalled();
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  }, 20_000);

  it("permits plugin config saves that contain secret refs (resolution is company-binding-gated)", async () => {
    readyPlugin();
    mockSecretService.getById.mockResolvedValue({ id: secretId, companyId: companyA, status: "active" });
    mockSecretService.syncSecretRefsForTarget.mockResolvedValue([]);
    mockRegistry.upsertConfig.mockResolvedValue({
      pluginId,
      companyId: companyA,
      configJson: { apiKeyRef: { type: "secret_ref", secretId, version: "latest" } },
    });

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyA],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({
        companyId: companyA,
        configJson: {
          apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
        },
      });

    // A secret ref stored in config is only a pointer: the save binds it to the
    // config-owning company (typed secret_ref shape, save-time binding sync),
    // and resolution stays authorized at call time against that company's
    // company_secret_bindings (plugin-secrets-handler), so storing the ref
    // grants no cross-company access.
    expect(res.status).toBe(200);
    expect(mockSecretService.syncSecretRefsForTarget).toHaveBeenCalledWith(
      companyA,
      { targetType: "plugin", targetId: pluginId },
      [expect.objectContaining({ secretId, configPath: "apiKeyRef", versionSelector: "latest" })],
      { replaceAll: true },
    );
    expect(mockRegistry.upsertConfig).toHaveBeenCalledWith(pluginId, companyA, {
      companyId: companyA,
      configJson: { apiKeyRef: { type: "secret_ref", secretId, version: "latest" } },
    });
  }, 20_000);

  it("allows instance admins to upgrade plugins", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      version: "1.0.0",
    });
    mockLifecycle.upgrade.mockResolvedValue({
      id: pluginId,
      version: "1.1.0",
    });

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/upgrade`)
      .send({ version: "1.1.0" });

    expect(res.status).toBe(200);
    expect(mockLifecycle.upgrade).toHaveBeenCalledWith(pluginId, "1.1.0");
  }, 20_000);
});

describe("scoped plugin API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dispatches manifest-declared scoped routes after company access checks", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    const workerManager = {
      call: vi.fn().mockResolvedValue({
        status: 202,
        body: { ok: true },
      }),
    };
    mockRegistry.getById.mockResolvedValue(null);
    mockRegistry.getByKey.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: "paperclip.example",
        capabilities: ["api.routes.register"],
        apiRoutes: [
          {
            routeKey: "smoke",
            method: "GET",
            path: "/smoke",
            auth: "board-or-agent",
            capability: "api.routes.register",
            companyResolution: { from: "query", key: "companyId" },
          },
        ],
      },
    });

    const { app } = await createApp(
      {
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: false,
        companyIds: ["company-1"],
      },
      {},
      { bridgeDeps: { workerManager } },
    );

    const res = await request(app)
      .get("/api/plugins/paperclip.example/api/smoke")
      .query({ companyId: "company-1" });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ ok: true });
    expect(workerManager.call).toHaveBeenCalledWith(
      pluginId,
      "handleApiRequest",
      expect.objectContaining({
        routeKey: "smoke",
        method: "GET",
        companyId: "company-1",
        query: { companyId: "company-1" },
      }),
    );
  }, 20_000);
});

describe("plugin per-tenant config override routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegistry.getCompanyConfigOverride.mockResolvedValue(null);
    mockRegistry.upsertCompanyConfigOverride.mockReset();
    mockRegistry.deleteCompanyConfigOverride.mockResolvedValue(null);
    mockSecretService.getById.mockReset();
  });

  function readyOverridePlugin() {
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "platform.cad",
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: "platform.cad",
        capabilities: ["secrets.read-ref"],
        instanceConfigSchema: {
          type: "object",
          properties: {
            // Post-0164 secret-ref fields carry typed { type: "secret_ref", secretId }
            // binding objects; bare secret ids are refused at extraction time.
            githubPatSecretId: {
              anyOf: [
                { type: "string", format: "secret-ref" },
                {
                  type: "object",
                  properties: {
                    type: { const: "secret_ref" },
                    secretId: { type: "string", format: "uuid" },
                    version: { anyOf: [{ enum: ["latest"] }, { type: "integer", minimum: 1 }] },
                  },
                  required: ["type", "secretId"],
                  additionalProperties: false,
                },
              ],
              "x-paperclip-scope": "tenant",
            },
            label: { type: "string", "x-paperclip-scope": "tenant" },
            artifactRepoUrl: { type: "string", format: "uri", "x-paperclip-scope": "tenant" },
            operatorOnly: { type: "string" },
            explicitOperator: { type: "string", "x-paperclip-scope": "operator" },
            // Nested high-risk formats (separation-of-duties must walk subschemas).
            nestedEndpoint: {
              type: "object",
              properties: { url: { type: "string", format: "uri" } },
              "x-paperclip-scope": "tenant",
            },
            tokenList: {
              type: "array",
              items: { type: "string", format: "secret-ref" },
              "x-paperclip-scope": "tenant",
            },
            refUrl: { $ref: "#/$defs/endpointUrl", "x-paperclip-scope": "tenant" },
            deepCombo: {
              allOf: [{ anyOf: [{ type: "string", format: "uri" }, { type: "integer" }] }],
              "x-paperclip-scope": "tenant",
            },
          },
          $defs: { endpointUrl: { type: "string", format: "uri" } },
        },
      },
    });
  }

  const dprSecretId = "77777777-7777-4777-8777-777777777777";
  const otherTenantSecretId = "88888888-8888-4888-8888-888888888888";

  it("rejects non-board actors", async () => {
    readyOverridePlugin();
    const { app } = await createApp(agentActor());
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { label: "ok" } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it("rejects board actors without companyA access", async () => {
    readyOverridePlugin();
    const { app } = await createApp(boardActor({ companyIds: [companyB] }));
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { label: "ok" } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it("returns 422 when a secret-ref UUID belongs to a different company", async () => {
    readyOverridePlugin();
    mockSecretService.getById.mockResolvedValue({
      id: otherTenantSecretId,
      companyId: companyB,
      status: "active",
    });
    const { app } = await createApp(boardActor({ isInstanceAdmin: true }));
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({
        configJson: {
          githubPatSecretId: { type: "secret_ref", secretId: otherTenantSecretId },
        },
      });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain("Referenced secret must belong to the target company");
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it("returns 422 when a referenced secret cannot be found", async () => {
    readyOverridePlugin();
    mockSecretService.getById.mockResolvedValue(null);
    const { app } = await createApp(boardActor({ isInstanceAdmin: true }));
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({
        configJson: { githubPatSecretId: { type: "secret_ref", secretId: dprSecretId } },
      });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain("Referenced secret not found");
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it("accepts an own-company secret-ref and forwards to upsertCompanyConfigOverride", async () => {
    readyOverridePlugin();
    const ownCompanyRef = { type: "secret_ref", secretId: dprSecretId };
    mockSecretService.getById.mockResolvedValue({
      id: dprSecretId,
      companyId: companyA,
      status: "active",
    });
    mockRegistry.upsertCompanyConfigOverride.mockResolvedValue({
      id: "row-1",
      pluginId,
      companyId: companyA,
      settingsJson: { configOverrides: { githubPatSecretId: ownCompanyRef } },
    });
    const { app } = await createApp(boardActor({ isInstanceAdmin: true }));
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { githubPatSecretId: ownCompanyRef } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      pluginId,
      companyId: companyA,
      configJson: { githubPatSecretId: ownCompanyRef },
    });
    expect(mockRegistry.upsertCompanyConfigOverride).toHaveBeenCalledWith(
      pluginId,
      companyA,
      { githubPatSecretId: ownCompanyRef },
    );
  });

  it("422s an unannotated (operator-plane) override key", async () => {
    readyOverridePlugin();
    const { app } = await createApp(boardActor({ isInstanceAdmin: true }));
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { label: "ok", operatorOnly: "x" } });
    expect(res.status).toBe(422);
    expect(res.body.details.keys).toEqual(["operatorOnly"]);
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it("422s an explicitly operator-scoped key and a key absent from the schema", async () => {
    readyOverridePlugin();
    const { app } = await createApp(boardActor({ isInstanceAdmin: true }));
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { explicitOperator: "x", notInSchema: "y" } });
    expect(res.status).toBe(422);
    expect(res.body.details.keys).toEqual(["explicitOperator", "notInSchema"]);
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it("403s a tenant-scoped format:uri key for a non-admin board member", async () => {
    readyOverridePlugin();
    const { app } = await createApp(boardActor());
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { artifactRepoUrl: "https://attacker.example/x" } });
    expect(res.status).toBe(403);
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it("403s a tenant-scoped format:secret-ref key for a non-admin board member", async () => {
    readyOverridePlugin();
    const { app } = await createApp(boardActor());
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { githubPatSecretId: { type: "secret_ref", secretId: dprSecretId } } });
    expect(res.status).toBe(403);
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it.each([
    ["nested object uri", { nestedEndpoint: { url: "https://attacker.example/x" } }],
    ["array items secret-ref", { tokenList: ["77777777-7777-4777-8777-777777777777"] }],
    ["$ref -> $defs uri", { refUrl: "https://attacker.example/x" }],
    ["anyOf inside allOf uri", { deepCombo: "https://attacker.example/x" }],
  ])("403s a tenant-scoped key with a %s for a non-admin board member", async (_label, configJson) => {
    readyOverridePlugin();
    const { app } = await createApp(boardActor());
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson });
    expect(res.status).toBe(403);
    expect(mockRegistry.upsertCompanyConfigOverride).not.toHaveBeenCalled();
  });

  it("200s a tenant-scoped format:uri key for an instance admin", async () => {
    readyOverridePlugin();
    mockRegistry.upsertCompanyConfigOverride.mockResolvedValue({
      id: "row-1",
      pluginId,
      companyId: companyA,
      settingsJson: { configOverrides: { artifactRepoUrl: "https://github.com/o/r" } },
    });
    const { app } = await createApp(boardActor({ isInstanceAdmin: true }));
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { artifactRepoUrl: "https://github.com/o/r" } });
    expect(res.status).toBe(200);
  });

  it("200s a tenant-scoped plain key for a non-admin board member", async () => {
    readyOverridePlugin();
    mockRegistry.upsertCompanyConfigOverride.mockResolvedValue({
      id: "row-1",
      pluginId,
      companyId: companyA,
      settingsJson: { configOverrides: { label: "ok" } },
    });
    const { app } = await createApp(boardActor());
    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`)
      .send({ configJson: { label: "ok" } });
    expect(res.status).toBe(200);
  });

  it("clears the override via DELETE", async () => {
    readyOverridePlugin();
    const { app } = await createApp(boardActor());
    const res = await request(app)
      .delete(`/api/plugins/${pluginId}/companies/${companyA}/config-overrides`);
    expect(res.status).toBe(200);
    expect(mockRegistry.deleteCompanyConfigOverride).toHaveBeenCalledWith(pluginId, companyA);
  });
});

describe("plugin local folder routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegistry.getCompanySettings.mockResolvedValue(null);
  });

  function readyLocalFolderPlugin() {
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: "paperclip.example",
        capabilities: ["local.folders"],
        localFolders: [
          {
            folderKey: "content-root",
            displayName: "Content root",
            access: "readWrite",
            requiredDirectories: ["docs"],
            requiredFiles: ["README.md"],
          },
        ],
      },
    });
  }

  it("rejects validation for undeclared local folder keys", async () => {
    readyLocalFolderPlugin();
    const { app } = await createApp(boardActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/companies/${companyA}/local-folders/ssh/validate`)
      .send({ path: "/tmp" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Local folder key is not declared");
    expect(mockRegistry.upsertCompanySettings).not.toHaveBeenCalled();
  });

  it("rejects saving undeclared local folder keys", async () => {
    readyLocalFolderPlugin();
    const { app } = await createApp(boardActor());

    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/local-folders/ssh`)
      .send({ path: "/tmp" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Local folder key is not declared");
    expect(mockRegistry.upsertCompanySettings).not.toHaveBeenCalled();
  });
});

describe("plugin tool and bridge authz", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects tool execution when the board user cannot access runContext.companyId", async () => {
    const executeTool = vi.fn();
    const getTool = vi.fn();
    const { app } = await createApp(boardActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool,
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: {
          agentId: agentA,
          runId: runA,
          companyId: companyB,
          projectId: projectA,
        },
      });

    expect(res.status).toBe(403);
    expect(getTool).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("rejects tool execution when any runContext reference is outside the company scope", async () => {
    const cases: Array<[string, Array<Array<Record<string, unknown>>>]> = [
      [
        "agentId",
        [
          [{ companyId: companyB }],
        ],
      ],
      [
        "runId company",
        [
          [{ companyId: companyA }],
          [{ companyId: companyB, agentId: agentA }],
        ],
      ],
      [
        "runId agent",
        [
          [{ companyId: companyA }],
          [{ companyId: companyA, agentId: "77777777-7777-4777-8777-777777777777" }],
        ],
      ],
      [
        "projectId",
        [
          [{ companyId: companyA }],
          [{ companyId: companyA, agentId: agentA }],
          [{ companyId: companyB }],
        ],
      ],
    ];

    for (const [label, rows] of cases) {
      const executeTool = vi.fn();
      const { app } = await createApp(boardActor(), {}, {
        db: createSelectQueueDb(rows),
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
            executeTool,
          },
        },
      });

      const res = await request(app)
        .post("/api/plugins/tools/execute")
        .send({
          tool: "paperclip.example:search",
          parameters: {},
          runContext: {
            agentId: agentA,
            runId: runA,
            companyId: companyA,
            projectId: projectA,
          },
        });

      expect(res.status, label).toBe(403);
      expect(executeTool).not.toHaveBeenCalled();
    }
  });

  it("allows tool execution when agent, run, and project all belong to runContext.companyId", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(boardActor(), {}, {
      db: createSelectQueueDb([
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
        [{ companyId: companyA }],
      ]),
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: { q: "test" },
        runContext: {
          agentId: agentA,
          runId: runA,
          companyId: companyA,
          projectId: projectA,
        },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      { q: "test" },
      {
        agentId: agentA,
        runId: runA,
        companyId: companyA,
        projectId: projectA,
      },
    );
  });

  it("allows tool execution for a run with no project and skips the project lookup", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(boardActor(), {}, {
      // Only the agent and run lookups. A project lookup would get no row and fail.
      db: createSelectQueueDb([
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
      ]),
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: agentA, runId: runA, companyId: companyA, projectId: "" },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      {},
      { agentId: agentA, runId: runA, companyId: companyA, projectId: "" },
    );
  });

  it.each([
    ["missing", {}],
    ["null", { projectId: null }],
  ])("passes an empty projectId to the plugin when runContext.projectId is %s", async (_label, project) => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(boardActor(), {}, {
      db: createSelectQueueDb([
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
      ]),
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: agentA, runId: runA, companyId: companyA, ...project },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      {},
      { agentId: agentA, runId: runA, companyId: companyA, projectId: "" },
    );
  });

  it("rejects tool execution when runContext.projectId is not a string", async () => {
    const executeTool = vi.fn();
    const { app } = await createApp(boardActor(), {}, {
      toolDeps: {
        toolDispatcher: { listToolsForAgent: vi.fn(), getTool: vi.fn(), executeTool },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: agentA, runId: runA, companyId: companyA, projectId: 42 },
      });

    expect(res.status).toBe(400);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("propagates ToolGatewayHttpError 403 reasonCode for agent plugin tool execution", async () => {
    const { ToolGatewayHttpError } = await import("../services/tool-gateway.js");
    const executePluginTool = vi.fn().mockRejectedValue(
      new ToolGatewayHttpError(403, "Project context does not match issue context", "run_context_mismatch"),
    );
    const { app } = await createApp(agentActor(), {}, {
      db: createSelectQueueDb([
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
        [{ companyId: companyA }],
      ]),
      toolDeps: {
        toolDispatcher: { listToolsForAgent: vi.fn(), getTool: vi.fn(), executeTool: vi.fn() },
      },
      toolGatewayDeps: {
        toolGateway: { executePluginTool },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: agentA, runId: runA, companyId: companyA, projectId: projectA },
      });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      error: "Project context does not match issue context",
      reasonCode: "run_context_mismatch",
    });
  });

  it("normalizes omitted projectId to empty string for agent plugin tool execution via toolGatewayDeps", async () => {
    const executePluginTool = vi.fn().mockResolvedValue({ pluginId: "paperclip.example", toolName: "search", result: { content: "ok" } });
    const { app } = await createApp(agentActor(), {}, {
      db: createSelectQueueDb([
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
      ]),
      toolDeps: {
        toolDispatcher: { listToolsForAgent: vi.fn(), getTool: vi.fn(), executeTool: vi.fn() },
      },
      toolGatewayDeps: {
        toolGateway: { executePluginTool },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: agentA, runId: runA, companyId: companyA },
      });

    expect(res.status).toBe(200);
    expect(executePluginTool).toHaveBeenCalledWith(expect.objectContaining({
      tool: "paperclip.example:search",
      runContext: { agentId: agentA, runId: runA, companyId: companyA, projectId: "" },
    }));
  });

  it.each([
    ["legacy data", "post", `/api/plugins/${pluginId}/bridge/data`, { key: "health" }],
    ["legacy action", "post", `/api/plugins/${pluginId}/bridge/action`, { key: "sync" }],
    ["url data", "post", `/api/plugins/${pluginId}/data/health`, {}],
    ["url action", "post", `/api/plugins/${pluginId}/actions/sync`, {}],
  ] as const)("rejects %s bridge calls without companyId for non-admin users", async (_name, _method, path, body) => {
    readyPlugin();
    const call = vi.fn();
    const { app } = await createApp(boardActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(path)
      .send(body);

    expect(res.status).toBe(403);
    expect(call).not.toHaveBeenCalled();
  });

  it("forwards authorized bridge company scope to the plugin worker", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(boardActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/data/health`)
      .send({ companyId: companyA, params: { view: "compact" } });

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "getData", {
      key: "health",
      companyId: companyA,
      params: { view: "compact" },
      renderEnvironment: null,
    });
  });

  it("allows omitted-company bridge calls for instance admins as global plugin actions", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(boardActor({
      userId: "admin-1",
      isInstanceAdmin: true,
      companyIds: [],
    }), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({});

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", {
      key: "sync",
      params: {},
      actorContext: {
        type: "user",
        userId: "admin-1",
        agentId: null,
        runId: null,
        companyId: null,
      },
      renderEnvironment: null,
    });
  });

  it("passes authenticated actor context and overrides spoofed company scope for plugin actions", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(boardActor({ runId: runA }), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({
        companyId: companyA,
        params: {
          companyId: companyB,
          reviewerUserId: "spoofed-user",
        },
      });

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", {
      key: "sync",
      params: {
        companyId: companyA,
        reviewerUserId: "spoofed-user",
      },
      actorContext: {
        type: "user",
        userId: "user-1",
        agentId: null,
        runId: runA,
        companyId: companyA,
      },
      renderEnvironment: null,
    });
  });

  it("uses null for board actor userId when no authenticated user id is present", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(boardActor({ userId: undefined }), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({ companyId: companyA });

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", expect.objectContaining({
      actorContext: expect.objectContaining({
        type: "user",
        userId: null,
        companyId: companyA,
      }),
    }));
  });

  it("allows agent-scoped plugin actions with authenticated actor context", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(agentActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({
        companyId: companyA,
        params: {
          companyId: companyB,
          reviewerAgentId: "spoofed-agent",
        },
      });

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", {
      key: "sync",
      params: {
        companyId: companyA,
        reviewerAgentId: "spoofed-agent",
      },
      actorContext: {
        type: "agent",
        userId: null,
        agentId: agentA,
        runId: runA,
        companyId: companyA,
      },
      renderEnvironment: null,
    });

    call.mockClear();
    const legacyRes = await request(app)
      .post(`/api/plugins/${pluginId}/bridge/action`)
      .send({
        key: "sync",
        companyId: companyA,
        params: {
          companyId: companyB,
          reviewerAgentId: "spoofed-agent",
        },
      });

    expect(legacyRes.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", {
      key: "sync",
      params: {
        companyId: companyA,
        reviewerAgentId: "spoofed-agent",
      },
      actorContext: {
        type: "agent",
        userId: null,
        agentId: agentA,
        runId: runA,
        companyId: companyA,
      },
      renderEnvironment: null,
    });

    // Dispatch audit: single company-scoped row, action key only, no params.
    const { logActivity: logAct } = await import("../services/activity-log.js");
    const dispatchRows = vi.mocked(logAct).mock.calls
      .map((c) => c[1])
      .filter((r) => r.action === "plugin.action.dispatched");
    expect(dispatchRows.length).toBeGreaterThanOrEqual(2);
    for (const row of dispatchRows) {
      expect(row.companyId).toBe(companyA);
      expect(row.actorType).toBe("agent");
      expect(row.details).toEqual(expect.objectContaining({ actionKey: "sync" }));
      expect(JSON.stringify(row.details)).not.toContain("spoofed-agent");
    }
  });

  it("rejects agent plugin actions outside the authenticated company scope", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(agentActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({ companyId: companyB });

    expect(res.status).toBe(403);
    expect(call).not.toHaveBeenCalled();
  });

  it("attaches worker bridge errors to the HTTP logger context", async () => {
    readyPlugin();
    const call = vi.fn().mockRejectedValue(new Error("missing source_objects column"));
    const captured: Array<{ context: any; body: unknown }> = [];
    const { app } = await createApp(boardActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
      captureJsonContext: (context, body) => {
        captured.push({ context, body });
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/data/source-objects`)
      .send({ companyId: companyA });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      code: "UNKNOWN",
      message: "missing source_objects column",
    });
    expect(captured.at(-1)?.context?.error).toMatchObject({
      message: "missing source_objects column",
      details: {
        pluginId,
        pluginKey: "paperclip.example",
        bridgeMethod: "getData",
        dataKey: "source-objects",
        bridgeCode: "UNKNOWN",
      },
    });
  });

  it("reports WORKER_UNAVAILABLE when no worker is registered for the plugin", async () => {
    readyPlugin();
    const message = `No worker registered for plugin "${pluginId}"`;
    const call = vi.fn().mockRejectedValue(
      new PluginWorkerUnavailableError({ pluginId, workerStatus: null, message }),
    );
    const { app } = await createApp(boardActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/data/source-objects`)
      .send({ companyId: companyA });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: "WORKER_UNAVAILABLE", message });
  });

  it("rejects manual job triggers for non-admin board users", async () => {
    const scheduler = { triggerJob: vi.fn() };
    const jobStore = { getJobByIdForPlugin: vi.fn() };
    const { app } = await createApp(boardActor(), {}, {
      jobDeps: { scheduler, jobStore },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/jobs/job-1/trigger`)
      .send({});

    expect(res.status).toBe(403);
    expect(scheduler.triggerJob).not.toHaveBeenCalled();
    expect(jobStore.getJobByIdForPlugin).not.toHaveBeenCalled();
  }, 15_000);

  it("allows manual job triggers for instance admins", async () => {
    readyPlugin();
    const scheduler = { triggerJob: vi.fn().mockResolvedValue({ runId: "run-1", jobId: "job-1" }) };
    const jobStore = { getJobByIdForPlugin: vi.fn().mockResolvedValue({ id: "job-1" }) };
    const { app } = await createApp(boardActor({
      userId: "admin-1",
      isInstanceAdmin: true,
      companyIds: [companyA],
    }), {}, {
      jobDeps: { scheduler, jobStore },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/jobs/job-1/trigger`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ runId: "run-1", jobId: "job-1" });
    expect(scheduler.triggerJob).toHaveBeenCalledWith("job-1", "manual");
    const { logActivity: logAct } = await import("../services/activity-log.js");
    expect(vi.mocked(logAct)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "plugin.job.triggered",
        entityType: "plugin",
        details: expect.objectContaining({ jobId: "job-1" }),
      }),
    );
  });

  // ─── Agent JWT tool execution (cherry-picked from #5549) ─────────────────────

  it("rejects board users with no company memberships from listing plugin tools", async () => {
    const listToolsForAgent = vi.fn(() => []);
    const { app } = await createApp(
      boardActor({ companyIds: [], isInstanceAdmin: false, source: "session" }),
      {},
      {
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent,
            getTool: vi.fn(),
            executeTool: vi.fn(),
          },
        },
      },
    );

    const res = await request(app).get("/api/plugins/tools");

    expect(res.status).toBe(403);
    expect(listToolsForAgent).not.toHaveBeenCalled();
  });

  it("allows agent JWT to list available plugin tools", async () => {
    const listToolsForAgent = vi.fn(() => []);
    const { app } = await createApp(agentActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent,
          getTool: vi.fn(),
          executeTool: vi.fn(),
        },
      },
    });

    const res = await request(app).get("/api/plugins/tools");

    expect(res.status).toBe(200);
    expect(listToolsForAgent).toHaveBeenCalled();
  });

  it("allows agent JWT to execute a tool within its company scope", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(
      agentActor(),
      {},
      {
        db: createSelectQueueDb([
          [{ companyId: companyA }],
          [{ companyId: companyA, agentId: agentA }],
          [{ companyId: companyA }],
        ]),
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(() => ({ name: "paperclip.example:search", pluginDbId: pluginId })),
            executeTool,
          },
        },
      },
    );

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: { q: "test" },
        runContext: { agentId: agentA, runId: runA, companyId: companyA, projectId: projectA },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      { q: "test" },
      { agentId: agentA, runId: runA, companyId: companyA, projectId: projectA },
    );
  });

  it("rejects agent JWT when runContext.companyId is outside the agent's company scope", async () => {
    const executeTool = vi.fn();
    const { app } = await createApp(
      agentActor(),
      {},
      {
        db: createSelectQueueDb([]),
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(() => ({ name: "paperclip.example:search", pluginDbId: pluginId })),
            executeTool,
          },
        },
      },
    );

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: agentA, runId: runA, companyId: companyB, projectId: projectA },
      });

    expect(res.status).toBe(403);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("rejects agent JWT when runContext.agentId does not belong to runContext.companyId", async () => {
    const otherAgent = "77777777-7777-4777-8777-777777777777";
    const executeTool = vi.fn();
    const { app } = await createApp(
      agentActor(),
      {},
      {
        db: createSelectQueueDb([
          [{ companyId: companyB }],
        ]),
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(() => ({ name: "paperclip.example:search", pluginDbId: pluginId })),
            executeTool,
          },
        },
      },
    );

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: otherAgent, runId: runA, companyId: companyA, projectId: projectA },
      });

    expect(res.status).toBe(403);
    expect(executeTool).not.toHaveBeenCalled();
  });
});

describe("plugin tool dispatch for agent actors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lets an agent JWT list plugin tools (GET /plugins/tools)", async () => {
    const listToolsForAgent = vi.fn().mockReturnValue([{ name: "paperclip.example:search" }]);
    const { app } = await createApp(agentActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent,
          getTool: vi.fn(),
          executeTool: vi.fn(),
        },
      },
    });

    const res = await request(app).get("/api/plugins/tools");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ name: "paperclip.example:search" }]);
    expect(listToolsForAgent).toHaveBeenCalled();
  });

  it("executes a tool for an agent JWT using the legacy {tool, parameters, runContext} body", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(agentActor(), {}, {
      db: createSelectQueueDb([
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
        [{ companyId: companyA }],
      ]),
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: { q: "test" },
        runContext: {
          agentId: agentA,
          runId: runA,
          companyId: companyA,
          projectId: projectA,
        },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      { q: "test" },
      {
        agentId: agentA,
        runId: runA,
        companyId: companyA,
        projectId: projectA,
      },
    );
  });

  it("executes a tool for an agent JWT using the v0.1.6 {name, parameters, runId} body", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(agentActor(), {}, {
      db: createSelectQueueDb([
        // run -> context issue -> project
        [{ contextSnapshot: { issueId: issueA } }],
        [{ projectId: projectA }],
        // scope check: agent, run, project
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
        [{ companyId: companyA }],
      ]),
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        name: "paperclip.example:search",
        parameters: { q: "test" },
        runId: runA,
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      { q: "test" },
      expect.objectContaining({
        agentId: agentA,
        runId: runA,
        companyId: companyA,
        projectId: projectA,
      }),
    );
  });

  it("never 500s on the short {tool, runId, parameters} agent shape", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(agentActor(), {}, {
      db: createSelectQueueDb([
        [{ contextSnapshot: { paperclipIssue: { id: issueA } } }],
        [{ projectId: projectA }],
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
        [{ companyId: companyA }],
      ]),
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({ tool: "paperclip.example:search", runId: runA, parameters: { q: "test" } });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalled();
  });

  it("omits projectId rather than faking one when the run is not project-scoped", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(agentActor(), {}, {
      db: createSelectQueueDb([
        // run row carries no context issue -> no project to resolve
        [{ contextSnapshot: null }],
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
      ]),
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({ tool: "paperclip.example:search", runId: runA, parameters: {} });

    expect(res.status).toBe(200);
    const dispatched = executeTool.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(dispatched).toMatchObject({ agentId: agentA, runId: runA, companyId: companyA });
    expect(dispatched).not.toHaveProperty("projectId");
  });

  it("denies a malformed runContext.projectId without querying the database", async () => {
    const executeTool = vi.fn();
    const db = createSelectQueueDb([]);
    const { app } = await createApp(boardActor(), {}, {
      db,
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: {
          agentId: agentA,
          runId: runA,
          companyId: companyA,
          projectId: "onboarding-fallback",
        },
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe(
      '"runContext.projectId" does not belong to "runContext.companyId"',
    );
    expect(db.select).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("turns a scope-check database failure into a deny, not a 500", async () => {
    const executeTool = vi.fn();
    const { app } = await createApp(boardActor(), {}, {
      db: {
        select: vi.fn(() => {
          throw new Error("connection terminated");
        }),
      },
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: agentA, runId: runA, companyId: companyA, projectId: projectA },
      });

    expect(res.status).toBe(403);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("rejects an agent JWT trying to dispatch into another company", async () => {
    const executeTool = vi.fn();
    const { app } = await createApp(agentActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: {
          agentId: agentA,
          runId: runA,
          companyId: companyB,
          projectId: projectA,
        },
      });

    expect(res.status).toBe(403);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("rejects an agent JWT when neither runContext nor runId is present", async () => {
    const executeTool = vi.fn();
    const { app } = await createApp(agentActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({ tool: "paperclip.example:search", parameters: {} });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/runContext\.companyId/);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("still rejects board callers with no company access (regression)", async () => {
    const executeTool = vi.fn();
    const { app } = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [],
      },
      {},
      {
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(),
            executeTool,
          },
        },
      },
    );

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: {
          agentId: agentA,
          runId: runA,
          companyId: companyA,
          projectId: projectA,
        },
      });

    expect(res.status).toBe(403);
    expect(executeTool).not.toHaveBeenCalled();
  });
});

describe("webhook token mint route", () => {
  const endpointKey = "telegram";
  const digestKey = "webhookTokenDigest";

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mintablePlugin(overrides: Record<string, unknown> = {}) {
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        webhooks: [
          {
            endpointKey,
            displayName: "Telegram",
            auth: {
              type: "header-token",
              header: "x-telegram-bot-api-secret-token",
              tokenDigestConfigKey: digestKey,
            },
          },
        ],
      },
      ...overrides,
    });
  }

  function adminApp() {
    return createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      // Post-0164 config routes require an explicit companyId that the caller
      // can access — instance admin alone no longer implies company access.
      companyIds: [companyA],
    });
  }

  describe("config-write digest validation", () => {
    const goodSalt = "s".repeat(16);
    const goodDigest = "a".repeat(64);
    const post = async (configJson: Record<string, unknown>) => {
      mintablePlugin();
      mockSecretService.syncSecretRefsForTarget.mockResolvedValue([]);
      mockRegistry.upsertConfig.mockResolvedValue({ id: "c", pluginId, companyId: companyA, configJson });
      const { app } = await adminApp();
      return request(app).post(`/api/plugins/${pluginId}/config`).send({ companyId: companyA, configJson });
    };

    it.each([
      ["missing salt", { digest: goodDigest }, "salt"],
      ["short salt", { salt: "short", digest: goodDigest }, "salt"],
      ["wrong-length digest", { salt: goodSalt, digest: "a".repeat(63) }, "digest"],
      ["non-hex digest", { salt: goodSalt, digest: "z".repeat(64) }, "digest"],
    ])("400s on %s and never writes", async (_l, value, word) => {
      const res = await post({ [digestKey]: value });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain(digestKey);
      expect(res.body.error).toContain(word);
      expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
    });

    it("accepts a well-formed digest", async () => {
      const res = await post({ [digestKey]: { salt: goodSalt, digest: goodDigest } });
      expect(res.status).toBe(200);
    });

    it("accepts config with the digest key absent", async () => {
      const res = await post({ other: 1 });
      expect(res.status).toBe(200);
    });
  });

  it("rejects a non-instance-admin board user with 403 and never writes config", async () => {
    mintablePlugin();
    const { app } = await createApp(boardActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/webhooks/${endpointKey}/token`)
      .send({});

    expect(res.status).toBe(403);
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  });

  it("rejects an agent JWT with 403 and never writes config", async () => {
    mintablePlugin();
    const { app } = await createApp(agentActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/webhooks/${endpointKey}/token`)
      .send({});

    expect(res.status).toBe(403);
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  });

  it("mints a token for an instance admin, stores only the digest, and never persists the token", async () => {
    mintablePlugin();
    mockRegistry.getConfig.mockResolvedValue({ configJson: {} });
    mockRegistry.upsertConfig.mockResolvedValue(undefined);
    const { app } = await adminApp();

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/webhooks/${endpointKey}/token`)
      .send({ companyId: companyA });

    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe("string");
    expect(res.body.tokenDigestConfigKey).toBe(digestKey);

    expect(mockRegistry.upsertConfig).toHaveBeenCalledTimes(1);
    const persisted = mockRegistry.upsertConfig.mock.calls[0][2].configJson;
    const stored = persisted[digestKey];
    expect(typeof stored.salt).toBe("string");
    expect(typeof stored.digest).toBe("string");
    // The plaintext token must never touch the persisted config.
    expect(JSON.stringify(persisted)).not.toContain(res.body.token);
  });

  it("returns 404 for an unknown plugin", async () => {
    mockRegistry.getById.mockResolvedValue(null);
    mockRegistry.getByKey.mockResolvedValue(null);
    const { app } = await adminApp();

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/webhooks/${endpointKey}/token`)
      .send({});

    expect(res.status).toBe(404);
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  });

  it("returns 404 for an endpointKey the plugin does not declare", async () => {
    mintablePlugin();
    const { app } = await adminApp();

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/webhooks/not-declared/token`)
      .send({});

    expect(res.status).toBe(404);
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  });

  it("returns 400 for an endpoint that declares no header-token auth", async () => {
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      version: "1.0.0",
      status: "ready",
      manifestJson: { webhooks: [{ endpointKey, displayName: "Telegram" }] },
    });
    const { app } = await adminApp();

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/webhooks/${endpointKey}/token`)
      .send({ companyId: companyA });

    expect(res.status).toBe(400);
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  });

  it("returns 400 for a supplied token below the entropy floor", async () => {
    mintablePlugin();
    mockRegistry.getConfig.mockResolvedValue({ configJson: {} });
    const { app } = await adminApp();

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/webhooks/${endpointKey}/token`)
      .send({ companyId: companyA, token: "short" });

    expect(res.status).toBe(400);
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  });

  it("returns 409 rather than overwriting a config key that holds a non-digest value (secret-ref)", async () => {
    mintablePlugin();
    // The key already backs a real config value — e.g. a secret-ref. Overwriting
    // it would tear down its binding instance-wide, so refuse.
    mockRegistry.getConfig.mockResolvedValue({
      configJson: { [digestKey]: { secretRef: "company-secret-123" } },
    });
    const { app } = await adminApp();

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/webhooks/${endpointKey}/token`)
      .send({ companyId: companyA });

    expect(res.status).toBe(409);
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  });
});

describe("operator-hidden plugin management floor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PAPERCLIP_HIDDEN_SETTINGS = "instance.plugins";
  });
  afterEach(() => {
    delete process.env.PAPERCLIP_HIDDEN_SETTINGS;
  });

  const instanceAdmin = () => boardActor({ isInstanceAdmin: true, userId: "instance-admin" });

  it("floors plugin lifecycle and config writes for instance admins", async () => {
    const { app, loader } = await createApp(instanceAdmin());
    readyPlugin();

    const attempts: Array<[string, request.Test]> = [
      ["install", request(app).post("/api/plugins/install").send({ packageName: "@paperclipai/plugin-modal" })],
      ["uninstall", request(app).delete(`/api/plugins/${pluginId}`)],
      ["enable", request(app).post(`/api/plugins/${pluginId}/enable`)],
      ["disable", request(app).post(`/api/plugins/${pluginId}/disable`).send({})],
      ["upgrade", request(app).post(`/api/plugins/${pluginId}/upgrade`).send({})],
      ["config", request(app).post(`/api/plugins/${pluginId}/config`).send({ config: {} })],
      ["config test", request(app).post(`/api/plugins/${pluginId}/config/test`).send({ config: {} })],
      [
        "local folder",
        request(app)
          .put(`/api/plugins/${pluginId}/companies/${companyA}/local-folders/data`)
          .send({ path: "/tmp/folder" }),
      ],
    ];
    for (const [name, attempt] of attempts) {
      const res = await attempt;
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body.details, name).toMatchObject({ code: "settings_operator_managed" });
    }
    expect(loader.installPlugin).not.toHaveBeenCalled();
    expect(mockLifecycle.enable).not.toHaveBeenCalled();
    expect(mockLifecycle.disable).not.toHaveBeenCalled();
    expect(mockLifecycle.upgrade).not.toHaveBeenCalled();
    expect(mockLifecycle.unload).not.toHaveBeenCalled();
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  });

  it("keeps plugin reads open while the surface is hidden", async () => {
    const { app } = await createApp(boardActor());

    const res = await request(app).get("/api/plugins/examples");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }, 20_000);
});
