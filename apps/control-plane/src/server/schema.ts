/** SQLite schema of a ServerDO. Append only: existing objects already ran these by index. */
export const MIGRATIONS: ReadonlyArray<string> = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE commands (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     id TEXT NOT NULL UNIQUE,
     tag TEXT NOT NULL,
     group_id TEXT,
     revision_id TEXT,
     state TEXT NOT NULL,
     phase TEXT,
     payload TEXT,
     timeout_sec INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     started_at INTEGER,
     deadline_ms INTEGER,
     finished_at INTEGER,
     error_code TEXT,
     error_message TEXT,
     tail TEXT NOT NULL DEFAULT '[]'
   );
   CREATE INDEX commands_active ON commands (state) WHERE state IN ('queued', 'sent', 'running');
   CREATE TABLE ports (
     group_id TEXT NOT NULL,
     container TEXT NOT NULL,
     container_port INTEGER NOT NULL,
     host_port INTEGER NOT NULL UNIQUE,
     PRIMARY KEY (group_id, container, container_port)
   );
   CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL);`,
  // Result data of read-only commands (logs, health, commandLog), read back via command().
  "ALTER TABLE commands ADD COLUMN data TEXT",
];
