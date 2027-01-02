import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express, { type Request } from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  executionWorkspaces,
  issues,
  projects,
  projectWorkspaces,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { executionWorkspaceRoutes } from "../routes/execution-workspaces.js";
import { createFileResourceLimiter, fileResourceRoutes } from "../routes/file-resources.js";
import { projectRoutes } from "../routes/projects.js";
import { companySkillService } from "../services/company-skills.js";
import { readCustomerSuccessResource } from "../services/customer-success-inspection.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { workspaceRootPolicy } from "../services/workspace-root-policy.js";
import { workspaceFileResourceService } from "../services/workspace-file-resources.js";
import type { StorageService } from "../storage/types.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
const DENIED = "denied_workspace_root";
const MARKER = "WORKSPACE_MARKER";

describeEmbeddedPostgres("limit which folders can be a workspace root", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let base: string;
  let home: string;
  let paperclipHome: string;
  let instance: string;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let otherAgentId: string;
  let sequence = 0;

  async function folder(dir: string, file = "notes.txt") {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, file), MARKER, "utf8");
    return dir;
  }

  async function seed(cwd: string | null, execution?: { cwd: string | null; providerRef?: string | null }) {
    sequence += 1;
    const [project] = await db.insert(projects).values({ companyId, name: `Project ${sequence}` }).returning();
    const [workspace] = await db.insert(projectWorkspaces).values({
      companyId, projectId: project.id, name: "Workspace", sourceType: "local_path", cwd, isPrimary: true,
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId, projectId: project.id, projectWorkspaceId: workspace.id, title: "Read", status: "todo", priority: "medium",
    }).returning();
    let executionWorkspaceId: string | null = null;
    if (execution) {
      const [row] = await db.insert(executionWorkspaces).values({
        companyId, projectId: project.id, projectWorkspaceId: workspace.id, sourceIssueId: issue.id,
        mode: "isolated_workspace", strategyType: "git_worktree", providerType: "git_worktree", name: "Worktree",
        status: "active", cwd: execution.cwd, providerRef: execution.providerRef ?? null,
      }).returning();
      executionWorkspaceId = row.id;
      await db.update(issues).set({ executionWorkspaceId }).where(eq(issues.id, issue.id));
    }
    return { projectId: project.id, workspaceId: workspace.id, issueId: issue.id, executionWorkspaceId };
  }

  function app() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = {
        type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true, companyIds: [companyId],
      } as Request["actor"];
      next();
    });
    const limiter = createFileResourceLimiter({ maxRequests: 100_000, maxConcurrent: 100 });
    server.use("/api", fileResourceRoutes(db, { limiter, listLimiter: limiter, availabilityLimiter: limiter }));
    server.use("/api", projectRoutes(db));
    server.use("/api", executionWorkspaceRoutes(db));
    server.use(errorHandler);
    return server;
  }

  async function expectRefused(issueId: string, workspace: "project" | "execution", file: string) {
    const server = app();
    const url = `/api/issues/${issueId}/file-resources`;
    for (const extra of [{}, { download: "1" }]) {
      const content = await request(server).get(`${url}/content`).query({ workspace, path: file, ...extra });
      expect(content.status).toBe(403);
      expect(JSON.stringify(content.body)).toContain(DENIED);
      expect(content.text).not.toContain(MARKER);
    }
    for (const query of [{}, { q: "notes" }, { mode: "recent" }, { mode: "changed" }]) {
      const list = await request(server).get(`${url}/list`).query({ workspace, ...query });
      expect(list.status).toBe(200);
      expect(list.body).toMatchObject({ state: "unavailable", unavailableReason: DENIED, items: [] });
    }
    const resolved = await request(server).get(`${url}/resolve`).query({ workspace, path: file });
    expect(resolved.status).toBe(403);
    const availability = await request(server).post(`${url}/availability`).send({ queries: [{ workspace, path: file }] });
    expect(availability.status).toBe(200);
    expect(availability.body.results[0]).toMatchObject({ openable: false, unavailableReason: DENIED, resource: null });
  }

  async function expectReadable(issueId: string, workspace: "project" | "execution") {
    const server = app();
    const url = `/api/issues/${issueId}/file-resources`;
    const content = await request(server).get(`${url}/content`).query({ workspace, path: "notes.txt" });
    expect(content.status).toBe(200);
    expect(content.body.content.data).toBe(MARKER);
    const list = await request(server).get(`${url}/list`).query({ workspace });
    expect(list.body.items.map((item: { relativePath: string }) => item.relativePath)).toContain("notes.txt");
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-root-");
    db = createDb(tempDb.connectionString);
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-workspace-root-")));
    home = path.join(base, "home");
    paperclipHome = path.join(home, ".paperclip");
    instance = path.join(paperclipHome, "instances", "default");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PAPERCLIP_HOME", paperclipHome);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    vi.stubEnv("PAPERCLIP_CONFIG", path.join(base, "moved-config", "config.json"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", path.join(base, "moved-key", "master.key"));
    vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(base, "moved-storage"));
    vi.stubEnv("PAPERCLIP_DB_BACKUP_DIR", path.join(base, "moved-backups"));

    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();
    agentId = crypto.randomUUID();
    otherAgentId = crypto.randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Company", issuePrefix: "WRA" },
      { id: otherCompanyId, name: "Other company", issuePrefix: "WRB" },
    ]);
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "local-board", status: "active", membershipRole: "owner",
    });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "process", adapterConfig: {} },
      { id: otherAgentId, companyId: otherCompanyId, name: "Other", role: "engineer", adapterType: "process", adapterConfig: {} },
    ]);
    await folder(instance, "config.json");
    await folder(instance, "db.pg-credential");
    await folder(instance);
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$client.end();
    await tempDb?.cleanup();
    if (base) await fs.rm(base, { recursive: true, force: true });
  });

  it("refuses the instance folder for project and execution workspaces", async () => {
    for (const file of ["config.json", "db.pg-credential"]) {
      const project = await seed(instance);
      await expectRefused(project.issueId, "project", file);
      const byCwd = await seed(null, { cwd: instance });
      await expectRefused(byCwd.issueId, "execution", file);
      const byProviderRef = await seed(null, { cwd: null, providerRef: instance });
      await expectRefused(byProviderRef.issueId, "execution", file);
    }
  });

  it.each([
    ["the Paperclip home", () => folder(paperclipHome)],
    ["the home folder that holds it", () => folder(home)],
    ["a parent of the home folder", () => folder(base)],
    ["a link to the instance folder", async () => {
      const link = path.join(base, "link-to-instance");
      await fs.symlink(instance, link).catch(() => undefined);
      return link;
    }],
    ["a server folder inside the instance", () => folder(path.join(instance, "data", "run-logs"))],
    ["another instance", () => folder(path.join(paperclipHome, "instances", "second"))],
    ["a worktree instance folder", () => folder(path.join(home, ".paperclip-worktrees", "instances", "one"))],
    ["the moved config folder", () => folder(path.join(base, "moved-config"))],
    ["the moved key folder", () => folder(path.join(base, "moved-key"))],
    ["a folder inside the moved storage", () => folder(path.join(base, "moved-storage", "inner"))],
    ["the moved backup folder", () => folder(path.join(base, "moved-backups"))],
    ...[".ssh", ".aws", ".claude", ".prime", ".codex", ".config", ".gnupg", ".docker", ".kube"].map(
      (name) => [`the ${name} folder`, () => folder(path.join(home, name))] as const,
    ),
    ["another hidden folder in the home folder", () => folder(path.join(home, ".example-tool"))],
    ["a folder deep inside a hidden folder", () => folder(path.join(home, ".example-store", "share", "tool"))],
    ["the target of a hidden folder that is a link", async () => {
      const target = await folder(path.join(base, "linked-target"));
      await fs.mkdir(home, { recursive: true });
      await fs.symlink(target, path.join(home, ".example-linked")).catch(() => undefined);
      return target;
    }],
    ["a system folder", async () => "/etc"],
  ] as Array<readonly [string, () => Promise<string>]>)("refuses %s", async (_label, make) => {
    const graph = await seed(await make());
    await expectRefused(graph.issueId, "project", "notes.txt");
  });

  it("refuses the file system root", async () => {
    const outside = await folder(path.join(base, "plain"));
    const graph = await seed("/");
    const content = await request(app()).get(`/api/issues/${graph.issueId}/file-resources/content`)
      .query({ workspace: "project", path: path.relative("/", path.join(outside, "notes.txt")) });
    expect(content.status).toBe(403);
    expect(content.text).not.toContain(MARKER);
  });

  it("refuses managed folders of another company and the shared parent folders", async () => {
    for (const dir of [
      path.join(instance, "projects", otherCompanyId, crypto.randomUUID(), "_default"),
      path.join(instance, "isolated-workspaces", otherCompanyId, crypto.randomUUID()),
      path.join(instance, "workspaces", otherAgentId),
      path.join(instance, "projects"),
      path.join(instance, "projects", companyId),
      path.join(instance, "workspaces"),
    ]) {
      const graph = await seed(await folder(dir));
      await expectRefused(graph.issueId, "project", "notes.txt");
    }
  });

  it("keeps normal workspaces readable", async () => {
    for (const dir of [
      path.join(instance, "projects", companyId, crypto.randomUUID(), "_default"),
      path.join(instance, "isolated-workspaces", companyId, crypto.randomUUID()),
      path.join(instance, "isolated-workspace-attempts", companyId, crypto.randomUUID(), crypto.randomUUID()),
      path.join(instance, "workspaces", agentId),
      path.join(base, "outside"),
      path.join(home, "code", "app"),
      path.join(home, ".paperclip-worktrees", "task-one"),
      path.join(home, "code", "app", ".paperclip", "worktrees", "branch"),
    ]) {
      await folder(dir);
      const project = await seed(dir);
      await expectReadable(project.issueId, "project");
      const stored = await request(app()).patch(`/api/projects/${project.projectId}/workspaces/${project.workspaceId}`)
        .send({ cwd: dir });
      expect(stored.status).toBe(200);
      const execution = await seed(null, { cwd: dir });
      await expectReadable(execution.issueId, "execution");
    }
  });

  it("answers the same way for every route when auto meets a refused folder first", async () => {
    const good = await folder(path.join(base, "auto-good"));
    const graph = await seed(good, { cwd: instance });
    const url = `/api/issues/${graph.issueId}/file-resources`;
    const server = app();
    const list = await request(server).get(`${url}/list`);
    expect(list.body).toMatchObject({ state: "unavailable", unavailableReason: DENIED, items: [] });
    expect((await request(server).get(`${url}/content`).query({ path: "notes.txt" })).status).toBe(403);
    expect((await request(server).get(`${url}/resolve`).query({ path: "notes.txt" })).status).toBe(403);
    expect((await request(server).get(`${url}/content`).query({ workspace: "project", path: "notes.txt" })).status).toBe(200);
  });

  it("does not let one refused folder break discovery in other workspaces", async () => {
    await seed(instance);
    const good = await folder(path.join(base, "discovery"), "only-here.txt");
    await seed(good);
    const current = await seed(await folder(path.join(base, "discovery-current")));
    const content = await request(app()).get(`/api/issues/${current.issueId}/file-resources/content`)
      .query({ path: "only-here.txt" });
    expect(content.status).toBe(200);
  });

  it("covers callers that do not use the HTTP routes", async () => {
    const graph = await seed(instance);
    await expect(workspaceFileResourceService(db).prepareDownload(graph.issueId, { path: "config.json", workspace: "auto" }))
      .rejects.toMatchObject({ details: { code: DENIED } });
    await expect(readCustomerSuccessResource(db, {} as StorageService, {
      companyId, resourceId: graph.issueId, operation: "files.read", path: "config.json",
      context: { projectId: graph.projectId, workspaceId: graph.workspaceId },
    })).rejects.toThrow("Workspace folder is not allowed");
  });

  it("refuses to store a refused folder and still allows clearing it", async () => {
    const server = app();
    const allowed = await folder(path.join(base, "write-allowed"));
    const refused = { cwd: instance };
    const created = await request(server).post(`/api/companies/${companyId}/projects`)
      .send({ name: "Refused create", workspace: refused });
    expect(created.status).toBe(422);
    expect(JSON.stringify(created.body)).toContain(DENIED);
    expect(await db.select().from(projects).where(eq(projects.name, "Refused create"))).toEqual([]);

    const graph = await seed(allowed, { cwd: allowed });
    const added = await request(server).post(`/api/projects/${graph.projectId}/workspaces`).send({ name: "x", ...refused });
    expect(added.status).toBe(422);
    const updated = await request(server).patch(`/api/projects/${graph.projectId}/workspaces/${graph.workspaceId}`).send(refused);
    expect(updated.status).toBe(422);
    const execution = `/api/execution-workspaces/${graph.executionWorkspaceId}`;
    expect((await request(server).patch(execution).send(refused)).status).toBe(422);
    expect((await request(server).patch(execution).send({ providerRef: instance })).status).toBe(422);
    expect((await request(server).patch(execution).send({ providerRef: "opaque-ref" })).status).toBe(200);
    expect((await request(server).patch(execution).send({ cwd: null })).status).toBe(200);

    await db.update(projectWorkspaces).set({ cwd: instance, repoUrl: "https://github.com/example/repo" })
      .where(eq(projectWorkspaces.id, graph.workspaceId));
    const cleared = await request(server).patch(`/api/projects/${graph.projectId}/workspaces/${graph.workspaceId}`)
      .send({ cwd: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.cwd).toBeNull();
  });

  it("refuses to store a hidden or system folder", async () => {
    const graph = await seed(await folder(path.join(base, "write-kinds")));
    for (const cwd of [
      await folder(path.join(home, ".example-tool")),
      await folder(path.join(home, ".example-store", "share", "tool")),
      "/etc",
    ]) {
      const added = await request(app()).post(`/api/projects/${graph.projectId}/workspaces`).send({ name: "x", cwd });
      expect(added.status).toBe(422);
      expect(JSON.stringify(added.body)).toContain(DENIED);
    }
  });

  it("refuses the temp folder of the server and allows folders below it", async () => {
    const temp = await folder(path.join(base, "server-temp"));
    const below = await folder(path.join(temp, "job"));
    const previous = os.tmpdir();
    vi.stubEnv("TMPDIR", temp);
    try {
      const graph = await seed(temp);
      await expectRefused(graph.issueId, "project", "notes.txt");
      const stored = await request(app()).post(`/api/projects/${graph.projectId}/workspaces`)
        .send({ name: "x", cwd: temp });
      expect(stored.status).toBe(422);
      await expectReadable((await seed(below)).issueId, "project");
    } finally {
      vi.stubEnv("TMPDIR", previous);
    }
  });

  it("does not take a file as a workspace root", async () => {
    const file = path.join(await folder(path.join(base, "single-file")), "notes.txt");
    const graph = await seed(await folder(path.join(base, "single-file-current")), { cwd: null });
    const server = app();
    const workspaces = `/api/projects/${graph.projectId}/workspaces`;
    expect((await request(server).post(workspaces).send({ name: "x", cwd: file })).status).toBe(422);
    expect((await request(server).patch(`${workspaces}/${graph.workspaceId}`).send({ cwd: file })).status).toBe(422);
    expect((await request(server).patch(`/api/execution-workspaces/${graph.executionWorkspaceId}`).send({ cwd: file }))
      .status).toBe(422);

    await seed(file);
    await expect(companySkillService(db).importFromSource(companyId, file)).rejects.toMatchObject({
      details: { code: "skill_workspace_boundary_denied" },
    });
  });

  it("keeps the folders of a service home below a system folder usable", async () => {
    vi.stubEnv("HOME", "/var/lib/example-service");
    try {
      const policy = workspaceRootPolicy(db);
      expect(await policy.isAllowed("/var/lib/example-service/code/app", companyId)).toBe(true);
      expect(await policy.isAllowed("/var/lib/example-service/.example-tool", companyId)).toBe(false);
      expect(await policy.isAllowed("/var/lib/example-other", companyId)).toBe(false);
    } finally {
      vi.stubEnv("HOME", home);
    }
  });

  it("gives plugins no path for a refused folder", async () => {
    const services = buildHostServices(db, crypto.randomUUID(), "workspace-root-test", {
      forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }),
    } as never);
    const graph = await seed(instance, { cwd: instance, providerRef: instance });
    const listed = await services.projects.listWorkspaces({ companyId, projectId: graph.projectId });
    expect(listed.map((workspace) => workspace.path)).toEqual([""]);
    const primary = await services.projects.getPrimaryWorkspace({ companyId, projectId: graph.projectId });
    expect(primary?.path).toBe("");
    const execution = await services.executionWorkspaces.get({ companyId, workspaceId: graph.executionWorkspaceId! });
    expect(execution).toMatchObject({ cwd: null, path: null });
    const projectViews = [
      await services.projects.get({ companyId, projectId: graph.projectId }),
      (await services.projects.list({ companyId })).find((project) => project.id === graph.projectId),
    ];
    for (const view of projectViews) {
      expect(view?.id).toBe(graph.projectId);
      expect(JSON.stringify(view)).not.toContain(`"${instance}"`);
    }
    const good = await folder(path.join(base, "plugin-good"));
    const normal = await seed(good, { cwd: good });
    expect((await services.projects.listWorkspaces({ companyId, projectId: normal.projectId }))[0]?.path).toBe(good);
    expect((await services.executionWorkspaces.get({ companyId, workspaceId: normal.executionWorkspaceId! }))?.cwd).toBe(good);
    services.dispose();
  });

  it("does not browse, scan or import skills from a refused folder", async () => {
    const service = companySkillService(db);
    const root = path.join(home, ".claude", "skill-root");
    const skill = path.join(root, "skills", "sample");
    await fs.mkdir(skill, { recursive: true });
    await fs.writeFile(path.join(skill, "SKILL.md"), "---\nname: sample\ndescription: sample\n---\n# sample\n", "utf8");
    const graph = await seed(root);
    await expect(service.browseProjectWorkspace(companyId, { projectId: graph.projectId, workspaceId: graph.workspaceId }))
      .rejects.toMatchObject({ details: { code: DENIED } });
    const scan = await service.scanProjectWorkspaces(companyId, { projectIds: [graph.projectId] });
    expect(scan.imported).toEqual([]);
    expect(scan.skipped.map((entry) => entry.reason).join(" ")).toContain("not allowed as a workspace root");
    await expect(service.importFromSource(companyId, skill)).rejects.toMatchObject({
      details: { code: "skill_workspace_boundary_denied" },
    });
  });
});
