import net from "node:net";

/**
 * A minimal Postgres wire-protocol stub standing in for a connection pooler.
 * With `refuseStatementTimeout` it rejects any startup message that carries a
 * `statement_timeout` parameter (the pgbouncer "unsupported startup parameter"
 * error). Everything else gets a canned answer, so a driver can run a
 * statement through it without a database.
 */
export interface PoolerStubStartup { params: Record<string, string>; refused: boolean }
export interface PoolerStubQuery { startup: number; sql: string; params: Array<string | null> }

/** A transaction-control statement; `before` is how many queries had been recorded when it arrived,
 * so it can be ordered against `queries` (control is never itself recorded as a query). */
export interface PoolerStubTransactionControl { startup: number; command: "begin" | "commit" | "rollback"; before: number }

export interface PoolerStub {
  url: string;
  startups: PoolerStubStartup[];
  queries: PoolerStubQuery[];
  transactionControl: PoolerStubTransactionControl[];
  close(): Promise<void>;
}

function message(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

const cstring = (value: string) => Buffer.concat([Buffer.from(value, "utf8"), Buffer.alloc(1)]);

function int16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeInt16BE(value);
  return out;
}

function int32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value);
  return out;
}

interface Column { name: string; oid: number }

function rowDescription(columns: Column[]): Buffer {
  return message("T", Buffer.concat([int16(columns.length), ...columns.map(column => Buffer.concat([
    cstring(column.name), int32(0), int16(0), int32(column.oid), int16(-1), int32(-1), int16(0)]))]));
}

function dataRow(values: string[]): Buffer {
  return message("D", Buffer.concat([int16(values.length), ...values.map(value => {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([int32(bytes.length), bytes]);
  })]));
}

/** The canned result for a statement: set_config echoes, the lease renewal returns one row. */
function resultFor(sql: string): { columns: Column[]; rows: string[][]; tag: string } {
  if (/set_config/i.test(sql)) return { columns: [{ name: "set_config", oid: 25 }], rows: [["8000ms"]], tag: "SELECT 1" };
  if (/returning epoch/i.test(sql)) {
    return { columns: [{ name: "epoch", oid: 20 }, { name: "holds", oid: 16 }, { name: "records", oid: 16 }],
      rows: [["1", "t", "f"]], tag: "INSERT 0 1" };
  }
  return { columns: [], rows: [], tag: "SELECT 0" };
}

interface BoundPortal { sql: string; params: Array<string | null> }

/** Bind: `portal\0statement\0 formats params ...`. Returns the names and the text-format parameter values. */
function parseBind(body: Buffer): { portal: string; statement: string; params: Array<string | null> } {
  const portalEnd = body.indexOf(0);
  const portal = body.subarray(0, portalEnd).toString("utf8");
  const statementEnd = body.indexOf(0, portalEnd + 1);
  const statement = body.subarray(portalEnd + 1, statementEnd).toString("utf8");
  let offset = statementEnd + 1;
  const formats = body.readInt16BE(offset);
  offset += 2 + formats * 2;
  const count = body.readInt16BE(offset);
  offset += 2;
  const values: Array<string | null> = [];
  for (let index = 0; index < count; index += 1) {
    const length = body.readInt32BE(offset);
    offset += 4;
    if (length < 0) { values.push(null); continue; }
    values.push(body.subarray(offset, offset + length).toString("utf8"));
    offset += length;
  }
  return { portal, statement, params: values };
}

/** Parse: `name\0sql\0 ...`. */
function parseParse(body: Buffer): { name: string; sql: string } {
  const nameEnd = body.indexOf(0);
  const start = nameEnd + 1;
  return { name: body.subarray(0, nameEnd).toString("utf8"), sql: body.subarray(start, body.indexOf(0, start)).toString("utf8") };
}

/** Describe / Close: `S|P name\0`. */
function parseTarget(body: Buffer): { kind: string; name: string } {
  return { kind: String.fromCharCode(body[0]!), name: body.subarray(1, body.indexOf(0, 1)).toString("utf8") };
}

export async function startPoolerStub(options: { refuseStatementTimeout: boolean }): Promise<PoolerStub> {
  const startups: PoolerStubStartup[] = [];
  const queries: PoolerStubQuery[] = [];
  const transactionControl: PoolerStubTransactionControl[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    let started = -1;
    // Prepared statements and portals by NAME. postgres.js caches named statements per connection,
    // so on a later tick the client sends only Bind/Execute for a statement parsed earlier.
    const statements = new Map<string, string>();
    const portals = new Map<string, BoundPortal>();
    let inTransaction = false;
    const status = () => (inTransaction ? "T" : "I");
    const ready = () => message("Z", Buffer.from(status(), "latin1"));
    const complete = (tag: string) => message("C", cstring(tag));

    const handleStartup = (body: Buffer): boolean => {
      if (body.readInt32BE(0) === 80877103) { socket.write("N"); return true; }
      const fields = body.subarray(4).toString("utf8").split("\0").filter(Boolean);
      const parsed: Record<string, string> = {};
      for (let index = 0; index + 1 < fields.length; index += 2) parsed[fields[index]!] = fields[index + 1]!;
      const refused = options.refuseStatementTimeout && "statement_timeout" in parsed;
      startups.push({ params: parsed, refused });
      started = startups.length - 1;
      if (refused) {
        socket.end(message("E", Buffer.concat([Buffer.from("SFATAL\0C08P01\0Munsupported startup parameter: statement_timeout\0\0")])));
        return false;
      }
      socket.write(Buffer.concat([
        message("R", int32(0)),
        message("S", Buffer.concat([cstring("server_version"), cstring("16.0")])),
        message("S", Buffer.concat([cstring("client_encoding"), cstring("UTF8")])),
        message("K", Buffer.concat([int32(1), int32(2)])),
        ready(),
      ]));
      return true;
    };

    const runSimple = (sql: string) => {
      const lowered = sql.trim().toLowerCase();
      if (lowered === "begin" || lowered.startsWith("begin ")) {
        inTransaction = true;
        transactionControl.push({ startup: started, command: "begin", before: queries.length });
      } else if (lowered === "commit" || lowered === "rollback") {
        inTransaction = false;
        transactionControl.push({ startup: started, command: lowered, before: queries.length });
      }
      else queries.push({ startup: started, sql, params: [] });
      socket.write(Buffer.concat([complete(lowered.split(/\s+/)[0]!.toUpperCase()), ready()]));
    };

    const handle = (type: string, body: Buffer) => {
      if (type === "Q") return runSimple(body.subarray(0, body.indexOf(0)).toString("utf8"));
      if (type === "P") {
        const { name, sql } = parseParse(body);
        statements.set(name, sql);
        return void socket.write(message("1"));
      }
      if (type === "B") {
        const { portal, statement, params } = parseBind(body);
        portals.set(portal, { sql: statements.get(statement) ?? "", params });
        return void socket.write(message("2"));
      }
      if (type === "D") {
        const { kind, name } = parseTarget(body);
        const text = kind === "S" ? statements.get(name) ?? "" : portals.get(name)?.sql ?? "";
        const result = resultFor(text);
        const count = Math.max(0, ...[...text.matchAll(/\$(\d+)/g)].map(match => Number(match[1])));
        const describeParams = kind === "S"
          ? message("t", Buffer.concat([int16(count), ...Array.from({ length: count }, () => int32(0))])) : Buffer.alloc(0);
        return void socket.write(Buffer.concat([describeParams, result.columns.length ? rowDescription(result.columns) : message("n")]));
      }
      if (type === "E") {
        const portal = portals.get(body.subarray(0, body.indexOf(0)).toString("utf8")) ?? { sql: "", params: [] };
        // postgres.js sends begin/commit/rollback as prepared statements on some paths: they change the
        // transaction status reported by ReadyForQuery and are never recorded as queries (they go to `transactionControl`).
        const control = portal.sql.trim().toLowerCase().split(/\s+/)[0];
        if (control === "begin" || control === "commit" || control === "rollback") {
          inTransaction = control === "begin";
          transactionControl.push({ startup: started, command: control, before: queries.length });
          return void socket.write(complete(control.toUpperCase()));
        }
        const result = resultFor(portal.sql);
        // Recorded on EVERY execute, cached statements included.
        if (!/pg_catalog\.pg_type/i.test(portal.sql)) queries.push({ startup: started, sql: portal.sql, params: portal.params });
        return void socket.write(Buffer.concat([...result.rows.map(dataRow), complete(result.tag)]));
      }
      if (type === "C") {
        const { kind, name } = parseTarget(body);
        (kind === "S" ? statements : portals).delete(name);
        return void socket.write(message("3"));
      }
      if (type === "S") return void socket.write(ready());
      if (type === "X") return void socket.end();
    };

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (started < 0) {
          if (buffer.length < 4) return;
          const length = buffer.readInt32BE(0);
          if (buffer.length < length) return;
          const body = buffer.subarray(4, length);
          buffer = buffer.subarray(length);
          const ssl = body.length === 4 && body.readInt32BE(0) === 80877103;
          if (!handleStartup(body)) return;
          if (ssl) started = -1;
          continue;
        }
        if (buffer.length < 5) return;
        const length = buffer.readInt32BE(1);
        if (buffer.length < length + 1) return;
        const type = String.fromCharCode(buffer[0]!);
        const body = buffer.subarray(5, length + 1);
        buffer = buffer.subarray(length + 1);
        handle(type, body);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`,
    startups,
    queries,
    transactionControl,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
