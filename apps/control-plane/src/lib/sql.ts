/**
 * The subset of Durable Object storage that domain code depends on.
 *
 * Domain modules take a `Storage` instead of `DurableObjectState`, so tests can run
 * them on bun:sqlite (see test/sqlite.ts) without workerd.
 */
export type SqlValue = string | number | null | ArrayBuffer;

export interface SqlCursor<T> {
  toArray(): T[];
  /** Throws unless exactly one row is returned. */
  one(): T;
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export interface Sql {
  exec<T extends Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): SqlCursor<T>;
}

export interface Storage {
  readonly sql: Sql;
  /** Runs `fn` in one SQLite transaction. Throwing rolls it back. */
  transactionSync<T>(fn: () => T): T;
}

/** Applies numbered migrations once, tracked in `_migrations`. Call from the DO constructor. */
export const migrate = (storage: Storage, migrations: ReadonlyArray<string>): void => {
  storage.sql.exec("CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY)");
  const done = new Set(
    storage.sql
      .exec<{ id: number }>("SELECT id FROM _migrations")
      .toArray()
      .map((r) => r.id),
  );
  migrations.forEach((statement, index) => {
    if (done.has(index)) return;
    storage.transactionSync(() => {
      storage.sql.exec(statement);
      storage.sql.exec("INSERT INTO _migrations (id) VALUES (?)", index);
    });
  });
};
