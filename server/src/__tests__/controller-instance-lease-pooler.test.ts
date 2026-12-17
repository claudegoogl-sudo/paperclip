import { afterEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import {
  closeLivenessDb, controllerInstanceLeaseDb, controllerInstanceLeaseDbWithoutStatementTimeout, createDb,
} from "@paperclipai/db";
import {
  RENEW_STATEMENT_TIMEOUT_MS, registerControllerInstanceDb, registerControllerInstanceLeaseWork, resetControllerInstanceLeaseForTests,
  tickControllerInstanceLease,
} from "../services/controller-instance-lease.js";
import { logger } from "../middleware/logger.js";
import { currentControllerProcessStamp } from "../services/controller-process-identity.js";
import type { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { startPoolerStub, type PoolerStub } from "./helpers/startup-refusing-pooler.js";

const LEASE_APPLICATION = "paperclip-controller-instance-lease";
const coordinator = { register: () => ({ ready: Promise.resolve(), wake: vi.fn(), stop: async () => {} }) } as unknown as
  ReturnType<typeof createDeliveryWorkCoordinator>;

/** Every renewal on the connection runs as BEGIN, set_config, renewal, COMMIT: nothing outside a transaction. */
function expectEachRenewalInOwnTransaction(pooler: PoolerStub, startup: number) {
  const control = pooler.transactionControl.filter(entry => entry.startup === startup);
  const queries = pooler.queries.map((query, index) => ({ query, index })).filter(({ query }) => query.startup === startup);
  const bounds = queries.filter(({ query }) => /set_config/i.test(query.sql)).map(({ index }) => index);
  const renewals = queries.filter(({ query }) => /returning epoch/i.test(query.sql)).map(({ index }) => index);
  expect(control.map(entry => entry.command)).toEqual(bounds.flatMap(() => ["begin", "commit"]));
  // BEGIN arrives right before the bound, COMMIT right after the renewal.
  expect(control.filter(entry => entry.command === "begin").map(entry => entry.before)).toEqual(bounds);
  expect(control.filter(entry => entry.command === "commit").map(entry => entry.before)).toEqual(renewals.map(index => index + 1));
}

describe("controller instance lease behind a pooler that refuses the statement_timeout startup parameter", () => {
  let stub: PoolerStub | null = null;
  let db: ReturnType<typeof createDb> | null = null;

  afterEach(async () => {
    resetControllerInstanceLeaseForTests();
    if (db) await closeLivenessDb(db, 0);
    await db?.$client.end({ timeout: 0 });
    db = null;
    await stub?.close();
    stub = null;
  });

  async function connect(refuseStatementTimeout: boolean) {
    stub = await startPoolerStub({ refuseStatementTimeout });
    db = createDb(stub.url);
    return { db, stub };
  }

  it("refuses the lease connection's startup parameter, and the fallback connection sends none", async () => {
    const { db: client, stub: pooler } = await connect(true);

    const refused = await controllerInstanceLeaseDb(client, { statementTimeoutMs: RENEW_STATEMENT_TIMEOUT_MS })
      .execute(sql`select 1`).then(() => null, (error: unknown) => error);
    // The query layer wraps the pooler's error: its text is on the cause chain.
    expect(refused).toBeInstanceOf(Error);
    expect(String((refused as { cause?: { message?: string } }).cause?.message)).toMatch(/unsupported startup parameter/i);
    expect(pooler.startups).toHaveLength(1);
    expect(pooler.startups[0]).toMatchObject({ refused: true, params: { application_name: LEASE_APPLICATION, statement_timeout: "8000" } });

    // The upstream fallback: a replacement connection that must not send the parameter again.
    await controllerInstanceLeaseDbWithoutStatementTimeout(client).execute(sql`select 1`);
    expect(pooler.startups).toHaveLength(2);
    expect(pooler.startups[1]!.refused).toBe(false);
    expect(pooler.startups[1]!.params).toMatchObject({ application_name: LEASE_APPLICATION });
    expect(pooler.startups[1]!.params).not.toHaveProperty("statement_timeout");
  });

  it("keeps the 60 s pool default for every other client", async () => {
    const { db: client, stub: pooler } = await connect(false);
    await client.execute(sql`select 1`);
    await controllerInstanceLeaseDb(client, { statementTimeoutMs: RENEW_STATEMENT_TIMEOUT_MS }).execute(sql`select 1`);
    const byApplication = new Map(pooler.startups.map(startup => [startup.params.application_name, startup.params.statement_timeout]));
    expect(byApplication.get(LEASE_APPLICATION)).toBe("8000");
    expect([...byApplication.entries()].filter(([name]) => name !== LEASE_APPLICATION).map(([, timeout]) => timeout)).toEqual(["60000"]);
  });

  it("renews on the fallback connection and bounds every renewal inside its own transaction", async () => {
    const { db: client, stub: pooler } = await connect(true);
    registerControllerInstanceDb(client);
    const lost = vi.fn();
    registerControllerInstanceLeaseWork(client, coordinator, { onLost: lost });
    currentControllerProcessStamp();

    const warnings: string[] = [];
    const warn = vi.spyOn(logger, "warn").mockImplementation(((...args: unknown[]) => {
      warnings.push(args.map(arg => (arg instanceof Error ? arg.message : typeof arg === "string" ? arg
        : String((arg as { err?: { message?: string } } | undefined)?.err?.message ?? ""))).join(" "));
    }) as never);
    try {
      await tickControllerInstanceLease();
      await tickControllerInstanceLease();
    } finally { warn.mockRestore(); }

    expect(lost).not.toHaveBeenCalled();
    // One refusal is expected; any other warning means a renewal failed. Shown on failure.
    expect(warnings.filter(text => !/refused statement_timeout/i.test(text))).toEqual([]);
    const lease = pooler.startups.filter(startup => startup.params.application_name === LEASE_APPLICATION);
    expect(lease.filter(startup => startup.refused)).toHaveLength(1);
    expect(lease.filter(startup => !startup.refused)).toHaveLength(1);
    const accepted = pooler.startups.indexOf(lease.find(startup => !startup.refused)!);
    const onFallback = pooler.queries.filter(query => query.startup === accepted);
    const bounds = onFallback.filter(query => /set_config/i.test(query.sql));
    const renewals = onFallback.filter(query => /returning epoch/i.test(query.sql));
    // Both renewals ran on the fallback connection, each one bounded by the same 8 s.
    expect(renewals).toHaveLength(2);
    expect(bounds).toHaveLength(2);
    expect(bounds.map(query => query.params)).toEqual([[`${RENEW_STATEMENT_TIMEOUT_MS}ms`], [`${RENEW_STATEMENT_TIMEOUT_MS}ms`]]);
    expect(onFallback.map(query => (/set_config/i.test(query.sql) ? "bound" : "renew"))).toEqual(["bound", "renew", "bound", "renew"]);
    expectEachRenewalInOwnTransaction(pooler, accepted);
  });

  it("keeps the bound on a second lease registration that finds the fallback connection already cached", async () => {
    const { db: client, stub: pooler } = await connect(true);
    registerControllerInstanceDb(client);
    const lost = vi.fn();
    const first = registerControllerInstanceLeaseWork(client, coordinator, { onLost: lost });
    currentControllerProcessStamp();

    const warnings: string[] = [];
    const warn = vi.spyOn(logger, "warn").mockImplementation(((...args: unknown[]) => {
      warnings.push(args.map(arg => (arg instanceof Error ? arg.message : typeof arg === "string" ? arg
        : String((arg as { err?: { message?: string } } | undefined)?.err?.message ?? ""))).join(" "));
    }) as never);
    try {
      await tickControllerInstanceLease();
      // A second registration builds a new renewal closure for the same db. It never saw the
      // refusal, so only the connection itself can tell it that it carries no startup bound.
      await first.stop();
      registerControllerInstanceLeaseWork(client, coordinator, { onLost: lost });
      currentControllerProcessStamp();
      await tickControllerInstanceLease();
      await tickControllerInstanceLease();
    } finally { warn.mockRestore(); }

    expect(lost).not.toHaveBeenCalled();
    expect(warnings.filter(text => !/refused statement_timeout/i.test(text))).toEqual([]);
    const lease = pooler.startups.filter(startup => startup.params.application_name === LEASE_APPLICATION);
    // The pooler refused once; the second registration did not open (or retry) another connection.
    expect(lease.filter(startup => startup.refused)).toHaveLength(1);
    expect(lease.filter(startup => !startup.refused)).toHaveLength(1);
    const accepted = pooler.startups.indexOf(lease.find(startup => !startup.refused)!);
    const onFallback = pooler.queries.filter(query => query.startup === accepted);
    expect(onFallback.map(query => (/set_config/i.test(query.sql) ? "bound" : /returning epoch/i.test(query.sql) ? "renew" : "other")))
      .toEqual(["bound", "renew", "bound", "renew", "bound", "renew"]);
    expectEachRenewalInOwnTransaction(pooler, accepted);
  });
});
