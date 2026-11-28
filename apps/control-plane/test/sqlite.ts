/** bun:sqlite implementation of the `Storage` interface, for tests of DO domain modules. */
import { Database } from "bun:sqlite";
import type { SqlCursor, SqlValue, Storage } from "../src/lib/sql.ts";

export const memoryStorage = (): Storage & { readonly db: Database } => {
  const db = new Database(":memory:");
  const exec = <T extends Record<string, SqlValue>>(
    query: string,
    ...bindings: SqlValue[]
  ): SqlCursor<T> => {
    const before = db.query("SELECT total_changes() AS n").get() as { n: number };
    let rows: T[];
    if (bindings.length === 0 && query.trim().replace(/;\s*$/, "").includes(";")) {
      db.run(query);
      rows = [];
    } else {
      const params = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
      rows = db.query(query).all(...params) as T[];
    }
    const after = db.query("SELECT total_changes() AS n").get() as { n: number };
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
        return rows[0] as T;
      },
      rowsRead: rows.length,
      rowsWritten: after.n - before.n,
    };
  };
  return {
    db,
    sql: { exec },
    transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
  };
};
