/**
 * TeamDO SQLite schema and row decoding shared by the modules in this folder. Each table is
 * written by exactly one module; see `index.ts` for which.
 */
import type { SqlValue, Storage } from "../../lib/sql.ts";

/** Append-only: existing Durable Objects have applied every entry already. */
export const MIGRATIONS: ReadonlyArray<string> = [
  `CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
   CREATE TABLE links (
     id TEXT PRIMARY KEY, repository TEXT NOT NULL, installation_id INTEGER NOT NULL,
     path TEXT NOT NULL, default_server_id TEXT NOT NULL, created_at INTEGER NOT NULL,
     UNIQUE (repository, path));
   CREATE TABLE servers (
     id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, tunnel_id TEXT, created_at INTEGER NOT NULL);
   CREATE TABLE revisions (
     id TEXT PRIMARY KEY, seq INTEGER NOT NULL, link_id TEXT NOT NULL, environment TEXT NOT NULL,
     repository TEXT NOT NULL, branch TEXT NOT NULL, commit_sha TEXT NOT NULL, status TEXT NOT NULL,
     changes TEXT NOT NULL, destructive INTEGER NOT NULL, resolved TEXT NOT NULL,
     rebuild TEXT NOT NULL, missing TEXT NOT NULL, error TEXT, delete_data INTEGER NOT NULL DEFAULT 0,
     decided_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE INDEX revisions_link_env ON revisions (link_id, environment, seq);
   CREATE TABLE applied (
     link_id TEXT NOT NULL, environment TEXT NOT NULL, resource_key TEXT NOT NULL,
     type TEXT NOT NULL, fingerprint TEXT NOT NULL, spec TEXT NOT NULL, server_id TEXT NOT NULL,
     group_id TEXT NOT NULL, branch TEXT NOT NULL, container TEXT, revision_id TEXT NOT NULL,
     PRIMARY KEY (link_id, environment, resource_key));
   CREATE TABLE resource_state (
     link_id TEXT NOT NULL, environment TEXT NOT NULL, resource_key TEXT NOT NULL,
     missing TEXT NOT NULL DEFAULT '[]',
     deploy_command_id TEXT, deploy_commit TEXT, deploy_ok INTEGER, deploy_at INTEGER,
     backup_ok INTEGER, backup_at INTEGER, backup_key TEXT,
     PRIMARY KEY (link_id, environment, resource_key));
   CREATE TABLE variables (
     scope TEXT NOT NULL, link_id TEXT NOT NULL, environment TEXT NOT NULL,
     resource_key TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
     PRIMARY KEY (scope, link_id, environment, resource_key, key));
   CREATE TABLE generated (
     link_id TEXT NOT NULL, environment TEXT NOT NULL, resource_key TEXT NOT NULL,
     key TEXT NOT NULL, value TEXT NOT NULL,
     PRIMARY KEY (link_id, environment, resource_key, key));
   CREATE TABLE connections (
     link_id TEXT NOT NULL, environment TEXT NOT NULL, resource_key TEXT NOT NULL,
     host TEXT NOT NULL, port INTEGER NOT NULL, internal_url TEXT NOT NULL,
     PRIMARY KEY (link_id, environment, resource_key));
   CREATE TABLE domains (
     hostname TEXT NOT NULL, path TEXT NOT NULL, link_id TEXT NOT NULL,
     environment TEXT NOT NULL, resource_key TEXT NOT NULL, server_id TEXT NOT NULL,
     host_port INTEGER NOT NULL, PRIMARY KEY (hostname, path));
   CREATE TABLE s3_storages (
     name TEXT PRIMARY KEY, endpoint TEXT NOT NULL, region TEXT NOT NULL, bucket TEXT NOT NULL,
     access_key_id TEXT NOT NULL, secret TEXT NOT NULL, path_style INTEGER NOT NULL);
   CREATE TABLE ops (
     id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, resource_key TEXT NOT NULL,
     server_id TEXT NOT NULL, tag TEXT NOT NULL, group_id TEXT NOT NULL, command_id TEXT,
     state TEXT NOT NULL, next TEXT, commit_sha TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE INDEX ops_command ON ops (command_id);
   CREATE INDEX ops_revision ON ops (revision_id);
   CREATE TABLE pending_applied (
     revision_id TEXT NOT NULL, resource_key TEXT NOT NULL, action TEXT NOT NULL,
     record TEXT, PRIMARY KEY (revision_id, resource_key));
   CREATE TABLE backups (
     link_id TEXT NOT NULL, environment TEXT NOT NULL, resource_key TEXT NOT NULL,
     idx INTEGER NOT NULL, frequency TEXT NOT NULL, s3_storage TEXT NOT NULL,
     next_run_at INTEGER NOT NULL, PRIMARY KEY (link_id, environment, resource_key, idx));
   CREATE TABLE backup_runs (
     command_id TEXT PRIMARY KEY, link_id TEXT NOT NULL, environment TEXT NOT NULL,
     resource_key TEXT NOT NULL, object_key TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE TABLE templates (slug TEXT PRIMARY KEY, entry TEXT NOT NULL);`,
];

export type Row = Record<string, SqlValue>;

export const str = (v: SqlValue | undefined): string => (typeof v === "string" ? v : "");
export const num = (v: SqlValue | undefined): number => (typeof v === "number" ? v : 0);
export const optStr = (v: SqlValue | undefined): string | undefined =>
  typeof v === "string" ? v : undefined;
export const optNum = (v: SqlValue | undefined): number | undefined =>
  typeof v === "number" ? v : undefined;

/** Parses stored JSON; a missing or corrupt value gives `fallback`. */
export const json = <A>(v: SqlValue | undefined, fallback: A): A => {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as A;
  } catch {
    return fallback;
  }
};

export const rows = <T extends Row = Row>(
  storage: Storage,
  query: string,
  ...bindings: SqlValue[]
): T[] => storage.sql.exec<T>(query, ...bindings).toArray();

export const run = (storage: Storage, query: string, ...bindings: SqlValue[]): void => {
  storage.sql.exec(query, ...bindings);
};

const open = new WeakSet<Storage>();

/**
 * Runs `fn` in one transaction. Nested calls join the outer transaction, so a module can
 * build on another module's writes without knowing whether it is already inside one.
 */
export const atomic = <T>(storage: Storage, fn: () => T): T => {
  if (open.has(storage)) return fn();
  open.add(storage);
  try {
    return storage.transactionSync(fn);
  } finally {
    open.delete(storage);
  }
};
