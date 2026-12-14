import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agentApiKeys, boardApiKeys } from "@paperclipai/db";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { logger } from "../middleware/logger.js";
import { idleWorkSnapshot, startTaskDrain, stopTaskDrain } from "../services/task-admission.js";
import { readIdleSleepSafety } from "../services/idle-sleep-safety.js";

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function createSelectChain(rowsForTable: (table: unknown) => unknown[]) {
  return {
    from(table: unknown) {
      return {
        where() {
          return Promise.resolve(rowsForTable(table));
        },
      };
    },
  };
}

// Mirrors the DB mock used by agent-auth-middleware.test.ts so the WS upgrade
// path exercises the same expired-key rejection + audit behaviour as the HTTP
// resolver, and captures the activity_log rows it inserts.
function createDbState(input: {
  agentKey?: {
    id: string;
    agentId: string;
    companyId: string;
    keyHash: string;
    expiresAt?: Date | null;
  };
}) {
  const activity: Array<Record<string, unknown>> = [];
  const keyRow = input.agentKey
    ? {
        id: input.agentKey.id,
        agentId: input.agentKey.agentId,
        companyId: input.agentKey.companyId,
        keyHash: input.agentKey.keyHash,
        revokedAt: null,
        scopeConfig: null,
        expiresAt: input.agentKey.expiresAt ?? null,
      }
    : null;

  const db = {
    select: () =>
      createSelectChain((table) => {
        if (table === boardApiKeys) return [];
        if (table === agentApiKeys) return keyRow ? [keyRow] : [];
        return [];
      }),
    update: () => ({
      set() {
        return {
          where() {
            return Promise.resolve([]);
          },
        };
      },
    }),
    insert: (table: unknown) => ({
      values(values: Record<string, unknown>) {
        if (table === activityLog) activity.push(values);
        return Promise.resolve([]);
      },
    }),
  } as never;

  return { db, activity };
}

// The sync pulled `services/git-credentials` into this import graph; its
// transitive modules create child loggers at import time.
vi.mock("../middleware/logger.js", () => {
  const logger: Record<string, unknown> = {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
  logger.child = vi.fn(() => logger);
  return { logger };
});

class FakeUpgradeSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  writableEnded = false;
  writableDestroyed = false;
  endedChunks: string[] = [];
  destroyCalls = 0;

  end(chunk?: string) {
    if (chunk) this.endedChunks.push(chunk);
    this.writableEnded = true;
    this.writable = false;
    setImmediate(() => {
      if (this.destroyed) return;
      this.emit("finish");
      if (!this.destroyed) {
        this.emit("close");
      }
    });
    return this;
  }

  destroy() {
    this.destroyCalls += 1;
    this.destroyed = true;
    this.writable = false;
    this.writableDestroyed = true;
    this.emit("close");
    return this;
  }

  emitSocketError(err: Error) {
    this.writable = false;
    this.writableDestroyed = true;
    this.emit("error", err);
  }
}

function createUpgradeRequest(overrides: Partial<IncomingMessage> = {}) {
  return {
    url: "/api/companies/company-1/events/ws",
    headers: {},
    ...overrides,
  } as IncomingMessage;
}

async function flushPromises() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("setupLiveEventsWebSocketServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([false, true])("counts accepted upgrade authentication after disconnect (failure=%s)", async (fail) => {
    const server = new EventEmitter();
    const socket = new FakeUpgradeSocket();
    let finishAuth!: () => void;
    const pending = new Promise<void>(resolve => { finishAuth = resolve; });
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveCloudActor: async () => {
        await pending;
        if (fail) throw new Error("fixture authentication write failed");
        return { userId: "fixture-user", companyIds: ["company-1"] };
      },
    });
    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    const hold = startTaskDrain({ purpose: "idle", ttlMs: 60_000 });
    const emptyDb = { transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({ select: () => ({ from: () => ({ where: async () => [] }) }), execute: async () => [{ blocked: false }] }) };
    const report = () => readIdleSleepSafety(emptyDb as never,
      () => ({ ...hold, draining: true, activeRuns: 0, pendingWakes: 0 }), Date.now, hold.ownerId, async () => "none");
    try {
      socket.destroy();
      await flushPromises();
      expect(idleWorkSnapshot().active).toBe(1);
      expect((await report()).backgroundWork).toBe("unknown");
      finishAuth();
      await flushPromises();
      expect(idleWorkSnapshot().active).toBe(0);
      expect((await report()).backgroundWork).toBe("none");
      expect(socket.endedChunks).toEqual([]);
    } finally {
      finishAuth();
      await flushPromises();
      stopTaskDrain();
      server.emit("close");
    }
  });

  it("does not write a rejection response after the raw upgrade socket is already closed", async () => {
    const server = new EventEmitter();
    setupLiveEventsWebSocketServer(server as never, {} as never, { deploymentMode: "authenticated" });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    socket.destroy();
    await flushPromises();

    expect(socket.endedChunks).toEqual([]);
    expect(socket.destroyCalls).toBe(1);
  });

  it("handles raw upgrade socket errors during async authorization", async () => {
    const server = new EventEmitter();
    let resolveSession: (value: null) => void = () => undefined;
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: () =>
        new Promise((resolve) => {
          resolveSession = resolve;
        }),
    });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    expect(() => socket.emitSocketError(new Error("write EPIPE"))).not.toThrow();
    resolveSession(null);
    await flushPromises();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), path: "/api/companies/company-1/events/ws" }),
      "live websocket upgrade socket error",
    );
    expect(socket.endedChunks).toEqual([]);
    expect(socket.destroyed).toBe(true);
  });

  it("rejects an expired agent key on the WS upgrade and audits it (parity with the HTTP resolver)", async () => {
    const companyId = "company-1";
    const agentId = randomUUID();
    const keyId = randomUUID();
    const token = "pcp_test_expired_ws_key";
    // revokedAt stays null (see createDbState); the key is live except for its
    // expiry — the same missed-revoke failure mode the HTTP resolver guards.
    const { db, activity } = createDbState({
      agentKey: {
        id: keyId,
        agentId,
        companyId,
        keyHash: hashToken(token),
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    const server = new EventEmitter();
    setupLiveEventsWebSocketServer(server as never, db, { deploymentMode: "authenticated" });
    const socket = new FakeUpgradeSocket();

    server.emit(
      "upgrade",
      createUpgradeRequest({
        method: "GET",
        url: `/api/companies/${companyId}/events/ws`,
        headers: { authorization: `Bearer ${token}` },
      }),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();
    await flushPromises();

    // Fail-closed: the expired key never authorizes, so the upgrade is refused.
    expect(socket.endedChunks[0]).toContain("403 Forbidden");
    // Detection parity: the same audit row the HTTP path writes. The url must be
    // the bare pathname — never the query string that carries the token.
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      companyId,
      actorType: "agent",
      actorId: agentId,
      action: "auth.agent_key_expired",
      entityType: "agent_api_key",
      entityId: keyId,
      details: { method: "GET", url: `/api/companies/${companyId}/events/ws` },
    });
    expect(JSON.stringify(activity[0])).not.toContain(token);
  });

  it("ignores a ?token= query param: a valid agent key is rejected and never reaches key lookup", async () => {
    const companyId = "company-1";
    const token = "pcp_test_query_ws_key";
    const { db, activity } = createDbState({
      agentKey: { id: randomUUID(), agentId: randomUUID(), companyId, keyHash: hashToken(token) },
    });
    const server = new EventEmitter();
    setupLiveEventsWebSocketServer(server as never, db, { deploymentMode: "authenticated" });
    const socket = new FakeUpgradeSocket();

    server.emit(
      "upgrade",
      createUpgradeRequest({ method: "GET", url: `/api/companies/${companyId}/events/ws?token=${token}` }),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks[0]).toContain("403 Forbidden");
    expect(activity).toHaveLength(0);
  });

  it("still accepts a valid agent key via Authorization: Bearer", async () => {
    const companyId = "company-1";
    const token = "pcp_test_bearer_ws_key";
    const { db } = createDbState({
      agentKey: { id: randomUUID(), agentId: randomUUID(), companyId, keyHash: hashToken(token) },
    });
    const server = new EventEmitter();
    setupLiveEventsWebSocketServer(server as never, db, { deploymentMode: "authenticated" });
    const socket = new FakeUpgradeSocket();
    // Stop before the ws handshake writes; the assertion is that auth passed.
    socket.writable = false;

    server.emit(
      "upgrade",
      createUpgradeRequest({
        method: "GET",
        url: `/api/companies/${companyId}/events/ws`,
        headers: { authorization: `Bearer ${token}` },
      }),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks).toEqual([]);
  });

  it("destroys and cleans up listeners after flushing a rejection response", async () => {
    const server = new EventEmitter();
    setupLiveEventsWebSocketServer(server as never, {} as never, { deploymentMode: "authenticated" });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks[0]).toContain("403 Forbidden");
    expect(socket.destroyed).toBe(true);
    expect(socket.listenerCount("error")).toBe(0);
    expect(socket.listenerCount("close")).toBe(0);
    expect(socket.listenerCount("finish")).toBe(0);
  });

  it("authorizes a cloud-proxied browser for a company in its membership scope", async () => {
    const server = new EventEmitter();
    const resolveSessionFromHeaders = vi.fn(async () => null);
    const socket = new FakeUpgradeSocket();
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders,
      resolveCloudActor: async () => {
        // Stop before the ws handshake writes to the fake socket; the
        // assertion is that authorization passed without any rejection.
        socket.writable = false;
        return { userId: "cloud-user-1", companyIds: ["company-1", "company-2"] };
      },
    });

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks).toEqual([]);
    expect(resolveSessionFromHeaders).not.toHaveBeenCalled();
  });

  it("rejects a cloud actor for a company outside its membership scope", async () => {
    const server = new EventEmitter();
    const resolveSessionFromHeaders = vi.fn(async () => null);
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders,
      resolveCloudActor: async () => ({ userId: "cloud-user-1", companyIds: ["company-other"] }),
    });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks[0]).toContain("403 Forbidden");
    // A resolved cloud actor is authoritative; the session path must not run.
    expect(resolveSessionFromHeaders).not.toHaveBeenCalled();
  });

  it("falls through to session auth when no cloud actor resolves", async () => {
    const server = new EventEmitter();
    const resolveSessionFromHeaders = vi.fn(async () => null);
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders,
      resolveCloudActor: async () => null,
    });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(resolveSessionFromHeaders).toHaveBeenCalledTimes(1);
    expect(socket.endedChunks[0]).toContain("403 Forbidden");
  });
});
