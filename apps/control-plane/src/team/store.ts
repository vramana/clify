/** TeamDO SQLite schema and row helpers. Values that are secrets are stored encrypted by callers. */
import type { AppliedResource, ResolvedEnvironment } from "@clify/config";
import type {
  ChangeSummary,
  Link,
  RevisionStatus,
  RevisionSummary,
  VariableScope,
} from "../contracts.ts";
import type { SqlValue, Storage } from "../lib/sql.ts";
import { migrate } from "../lib/sql.ts";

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

export const openStore = (storage: Storage): Store => {
  migrate(storage, MIGRATIONS);
  return new Store(storage);
};

type Row = Record<string, SqlValue>;

export interface AppliedRecord {
  readonly linkId: string;
  readonly environment: string;
  readonly resource: AppliedResource;
  readonly serverId: string;
  readonly groupId: string;
  readonly branch: string;
  /** Main container name, for database backups. */
  readonly container?: string;
  readonly revisionId: string;
}

export interface RevisionRecord {
  readonly id: string;
  readonly seq: number;
  readonly linkId: string;
  readonly environment: string;
  /** Repository and branch whose push (or replan) produced the revision. */
  readonly repository: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly status: RevisionStatus;
  readonly changes: ReadonlyArray<ChangeSummary>;
  readonly destructive: boolean;
  readonly resolved: ResolvedEnvironment;
  /** Applications rebuilt because their source got the push, even without a config change. */
  readonly rebuild: ReadonlyArray<string>;
  /** `<resourceKey>.<VAR>` names without a value. Non-empty holds the revision. */
  readonly missing: ReadonlyArray<string>;
  readonly error?: string;
  readonly deleteData: boolean;
  readonly createdAt: number;
}

export interface OpRecord {
  readonly id: string;
  readonly revisionId: string;
  readonly resourceKey: string;
  readonly serverId: string;
  readonly tag: string;
  readonly groupId: string;
  readonly commandId: string | null;
  readonly state: "pending" | "enqueued" | "succeeded" | "failed" | "cancelled";
  /** Encrypted deploy command to enqueue when this build succeeds. */
  readonly next: string | null;
  readonly commitSha: string;
}

export interface DomainRecord {
  readonly hostname: string;
  /** Path prefix of a path-routed template, "" for the whole host. */
  readonly path: string;
  readonly linkId: string;
  readonly environment: string;
  readonly resourceKey: string;
  readonly serverId: string;
  readonly hostPort: number;
}

export interface BackupRecord {
  readonly linkId: string;
  readonly environment: string;
  readonly resourceKey: string;
  readonly idx: number;
  readonly frequency: string;
  readonly s3Storage: string;
  readonly nextRunAt: number;
}

const str = (v: SqlValue | undefined): string => (typeof v === "string" ? v : "");
const num = (v: SqlValue | undefined): number => (typeof v === "number" ? v : 0);
const optStr = (v: SqlValue | undefined): string | undefined =>
  typeof v === "string" ? v : undefined;

export class Store {
  constructor(readonly storage: Storage) {}

  private all<T extends Row>(query: string, ...bindings: SqlValue[]): T[] {
    return this.storage.sql.exec<T>(query, ...bindings).toArray();
  }

  private run(query: string, ...bindings: SqlValue[]): void {
    this.storage.sql.exec(query, ...bindings);
  }

  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  // kv -----------------------------------------------------------------------
  get(key: string): string | undefined {
    return this.all<{ v: string }>("SELECT v FROM kv WHERE k = ?", key)[0]?.v;
  }
  set(key: string, value: string | null): void {
    if (value === null) this.run("DELETE FROM kv WHERE k = ?", key);
    else this.run("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", key, value);
  }

  // links --------------------------------------------------------------------
  private toLink = (r: Row): Link => ({
    id: str(r.id),
    repository: str(r.repository),
    installationId: num(r.installation_id),
    path: str(r.path),
    defaultServerId: str(r.default_server_id),
    createdAt: num(r.created_at),
  });
  links(): Link[] {
    return this.all("SELECT * FROM links ORDER BY created_at, id").map(this.toLink);
  }
  link(id: string): Link | undefined {
    return this.all("SELECT * FROM links WHERE id = ?", id).map(this.toLink)[0];
  }
  linksForRepository(repository: string): Link[] {
    return this.all("SELECT * FROM links WHERE repository = ? ORDER BY created_at", repository).map(
      this.toLink,
    );
  }
  insertLink(link: Link): void {
    this.run(
      "INSERT INTO links (id, repository, installation_id, path, default_server_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      link.id,
      link.repository,
      link.installationId,
      link.path,
      link.defaultServerId,
      link.createdAt,
    );
  }
  deleteLink(id: string): void {
    for (const table of ["links"]) this.run(`DELETE FROM ${table} WHERE id = ?`, id);
    for (const table of [
      "revisions",
      "resource_state",
      "variables",
      "generated",
      "connections",
      "backups",
    ]) {
      this.run(`DELETE FROM ${table} WHERE link_id = ?`, id);
    }
  }

  // servers ------------------------------------------------------------------
  servers(): Array<{ id: string; name: string; tunnelId?: string; createdAt: number }> {
    return this.all("SELECT * FROM servers ORDER BY created_at, id").map((r) => {
      const tunnelId = optStr(r.tunnel_id);
      return {
        id: str(r.id),
        name: str(r.name),
        ...(tunnelId === undefined ? {} : { tunnelId }),
        createdAt: num(r.created_at),
      };
    });
  }
  server(id: string) {
    return this.servers().find((s) => s.id === id);
  }
  serverByName(name: string) {
    return this.servers().find((s) => s.name === name);
  }
  insertServer(id: string, name: string, tunnelId: string, createdAt: number): void {
    this.run(
      "INSERT INTO servers (id, name, tunnel_id, created_at) VALUES (?, ?, ?, ?)",
      id,
      name,
      tunnelId,
      createdAt,
    );
  }
  deleteServer(id: string): void {
    this.run("DELETE FROM servers WHERE id = ?", id);
  }

  // revisions ----------------------------------------------------------------
  private toRevision = (r: Row): RevisionRecord => {
    const error = optStr(r.error);
    return {
      id: str(r.id),
      seq: num(r.seq),
      linkId: str(r.link_id),
      environment: str(r.environment),
      repository: str(r.repository),
      branch: str(r.branch),
      commitSha: str(r.commit_sha),
      status: str(r.status) as RevisionStatus,
      changes: JSON.parse(str(r.changes)),
      destructive: num(r.destructive) === 1,
      resolved: JSON.parse(str(r.resolved)),
      rebuild: JSON.parse(str(r.rebuild)),
      missing: JSON.parse(str(r.missing)),
      ...(error === undefined ? {} : { error }),
      deleteData: num(r.delete_data) === 1,
      createdAt: num(r.created_at),
    };
  };
  insertRevision(rev: Omit<RevisionRecord, "seq">): RevisionRecord {
    const seq =
      (this.all<{ n: number | null }>("SELECT MAX(seq) AS n FROM revisions")[0]?.n ?? 0) + 1;
    this.run(
      `INSERT INTO revisions (id, seq, link_id, environment, repository, branch, commit_sha, status,
         changes, destructive, resolved, rebuild, missing, error, delete_data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      rev.id,
      seq,
      rev.linkId,
      rev.environment,
      rev.repository,
      rev.branch,
      rev.commitSha,
      rev.status,
      JSON.stringify(rev.changes),
      rev.destructive ? 1 : 0,
      JSON.stringify(rev.resolved),
      JSON.stringify(rev.rebuild),
      JSON.stringify(rev.missing),
      rev.error ?? null,
      rev.deleteData ? 1 : 0,
      rev.createdAt,
      rev.createdAt,
    );
    return { ...rev, seq };
  }
  revision(id: string): RevisionRecord | undefined {
    return this.all("SELECT * FROM revisions WHERE id = ?", id).map(this.toRevision)[0];
  }
  revisions(limit: number): RevisionRecord[] {
    return this.all("SELECT * FROM revisions ORDER BY seq DESC LIMIT ?", limit).map(
      this.toRevision,
    );
  }
  revisionsWithStatus(status: RevisionStatus): RevisionRecord[] {
    return this.all("SELECT * FROM revisions WHERE status = ? ORDER BY seq", status).map(
      this.toRevision,
    );
  }
  latestRevision(linkId: string, environment: string): RevisionRecord | undefined {
    return this.all(
      "SELECT * FROM revisions WHERE link_id = ? AND environment = ? ORDER BY seq DESC LIMIT 1",
      linkId,
      environment,
    ).map(this.toRevision)[0];
  }
  latestRevisionPerEnvironment(): RevisionRecord[] {
    return this.all(
      `SELECT * FROM revisions r WHERE seq = (
         SELECT MAX(seq) FROM revisions s WHERE s.link_id = r.link_id AND s.environment = r.environment)`,
    ).map(this.toRevision);
  }
  updateRevision(
    id: string,
    patch: {
      status?: RevisionStatus;
      error?: string | null;
      missing?: ReadonlyArray<string>;
      deleteData?: boolean;
      decidedBy?: string;
    },
    now: number,
  ): void {
    if (patch.status !== undefined)
      this.run("UPDATE revisions SET status = ? WHERE id = ?", patch.status, id);
    if (patch.error !== undefined)
      this.run("UPDATE revisions SET error = ? WHERE id = ?", patch.error, id);
    if (patch.missing !== undefined) {
      this.run("UPDATE revisions SET missing = ? WHERE id = ?", JSON.stringify(patch.missing), id);
    }
    if (patch.deleteData !== undefined) {
      this.run("UPDATE revisions SET delete_data = ? WHERE id = ?", patch.deleteData ? 1 : 0, id);
    }
    if (patch.decidedBy !== undefined) {
      this.run("UPDATE revisions SET decided_by = ? WHERE id = ?", patch.decidedBy, id);
    }
    this.run("UPDATE revisions SET updated_at = ? WHERE id = ?", now, id);
  }
  /** Marks older waiting revisions of the same link+environment as superseded. */
  supersede(linkId: string, environment: string, exceptId: string, now: number): void {
    this.run(
      `UPDATE revisions SET status = 'superseded', updated_at = ?
       WHERE link_id = ? AND environment = ? AND id != ? AND status IN ('planning', 'awaiting_approval')`,
      now,
      linkId,
      environment,
      exceptId,
    );
  }
  countWithStatus(status: RevisionStatus): number {
    return num(this.all("SELECT COUNT(*) AS n FROM revisions WHERE status = ?", status)[0]?.n);
  }

  // applied ------------------------------------------------------------------
  private toApplied = (r: Row): AppliedRecord => {
    const container = optStr(r.container);
    return {
      linkId: str(r.link_id),
      environment: str(r.environment),
      resource: {
        key: str(r.resource_key),
        type: str(r.type) as AppliedResource["type"],
        fingerprint: str(r.fingerprint),
        spec: JSON.parse(str(r.spec)),
      },
      serverId: str(r.server_id),
      groupId: str(r.group_id),
      branch: str(r.branch),
      ...(container === undefined ? {} : { container }),
      revisionId: str(r.revision_id),
    };
  };
  applied(linkId?: string, environment?: string): AppliedRecord[] {
    if (linkId !== undefined && environment !== undefined) {
      return this.all(
        "SELECT * FROM applied WHERE link_id = ? AND environment = ? ORDER BY resource_key",
        linkId,
        environment,
      ).map(this.toApplied);
    }
    if (linkId !== undefined) {
      return this.all(
        "SELECT * FROM applied WHERE link_id = ? ORDER BY environment, resource_key",
        linkId,
      ).map(this.toApplied);
    }
    return this.all("SELECT * FROM applied ORDER BY link_id, environment, resource_key").map(
      this.toApplied,
    );
  }
  putApplied(record: AppliedRecord): void {
    this.run(
      `INSERT OR REPLACE INTO applied (link_id, environment, resource_key, type, fingerprint, spec,
         server_id, group_id, branch, container, revision_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.linkId,
      record.environment,
      record.resource.key,
      record.resource.type,
      record.resource.fingerprint,
      JSON.stringify(record.resource.spec),
      record.serverId,
      record.groupId,
      record.branch,
      record.container ?? null,
      record.revisionId,
    );
  }
  /** `dropSecrets` also forgets generated values, so a re-created database gets a new password. */
  deleteApplied(
    linkId: string,
    environment: string,
    resourceKey: string,
    dropSecrets: boolean,
  ): void {
    const tables = dropSecrets
      ? ["applied", "backups", "connections", "generated"]
      : ["applied", "backups"];
    for (const table of tables) {
      this.run(
        `DELETE FROM ${table} WHERE link_id = ? AND environment = ? AND resource_key = ?`,
        linkId,
        environment,
        resourceKey,
      );
    }
  }

  // resource state -----------------------------------------------------------
  resourceState(linkId: string, environment: string, resourceKey: string): Row | undefined {
    return this.all(
      "SELECT * FROM resource_state WHERE link_id = ? AND environment = ? AND resource_key = ?",
      linkId,
      environment,
      resourceKey,
    )[0];
  }
  private ensureState(linkId: string, environment: string, resourceKey: string): void {
    this.run(
      "INSERT OR IGNORE INTO resource_state (link_id, environment, resource_key) VALUES (?, ?, ?)",
      linkId,
      environment,
      resourceKey,
    );
  }
  setMissing(linkId: string, environment: string, resourceKey: string, missing: string[]): void {
    this.ensureState(linkId, environment, resourceKey);
    this.run(
      "UPDATE resource_state SET missing = ? WHERE link_id = ? AND environment = ? AND resource_key = ?",
      JSON.stringify(missing),
      linkId,
      environment,
      resourceKey,
    );
  }
  setDeploy(
    linkId: string,
    environment: string,
    resourceKey: string,
    deploy: { commandId: string; commitSha: string; ok: boolean; at: number },
  ): void {
    this.ensureState(linkId, environment, resourceKey);
    this.run(
      `UPDATE resource_state SET deploy_command_id = ?, deploy_commit = ?, deploy_ok = ?, deploy_at = ?
       WHERE link_id = ? AND environment = ? AND resource_key = ?`,
      deploy.commandId,
      deploy.commitSha,
      deploy.ok ? 1 : 0,
      deploy.at,
      linkId,
      environment,
      resourceKey,
    );
  }
  setBackup(
    linkId: string,
    environment: string,
    resourceKey: string,
    backup: { ok: boolean; at: number; objectKey?: string },
  ): void {
    this.ensureState(linkId, environment, resourceKey);
    this.run(
      `UPDATE resource_state SET backup_ok = ?, backup_at = ?, backup_key = ?
       WHERE link_id = ? AND environment = ? AND resource_key = ?`,
      backup.ok ? 1 : 0,
      backup.at,
      backup.objectKey ?? null,
      linkId,
      environment,
      resourceKey,
    );
  }

  // variables ----------------------------------------------------------------
  variable(
    scope: VariableScope,
    linkId: string,
    environment: string,
    resourceKey: string,
    key: string,
  ): string | undefined {
    return this.all<{ value: string }>(
      "SELECT value FROM variables WHERE scope = ? AND link_id = ? AND environment = ? AND resource_key = ? AND key = ?",
      scope,
      linkId,
      environment,
      resourceKey,
      key,
    )[0]?.value;
  }
  variables(): Array<{
    scope: VariableScope;
    linkId: string;
    environment: string;
    resourceKey: string;
    key: string;
    value: string;
  }> {
    return this.all(
      "SELECT * FROM variables ORDER BY scope, link_id, environment, resource_key, key",
    ).map((r) => ({
      scope: str(r.scope) as VariableScope,
      linkId: str(r.link_id),
      environment: str(r.environment),
      resourceKey: str(r.resource_key),
      key: str(r.key),
      value: str(r.value),
    }));
  }
  setVariable(
    scope: VariableScope,
    linkId: string,
    environment: string,
    resourceKey: string,
    key: string,
    value: string | null,
  ): void {
    if (value === null) {
      this.run(
        "DELETE FROM variables WHERE scope = ? AND link_id = ? AND environment = ? AND resource_key = ? AND key = ?",
        scope,
        linkId,
        environment,
        resourceKey,
        key,
      );
    } else {
      this.run(
        "INSERT OR REPLACE INTO variables (scope, link_id, environment, resource_key, key, value) VALUES (?, ?, ?, ?, ?, ?)",
        scope,
        linkId,
        environment,
        resourceKey,
        key,
        value,
      );
    }
  }

  generated(linkId: string, environment: string, resourceKey: string): Record<string, string> {
    return Object.fromEntries(
      this.all<{ key: string; value: string }>(
        "SELECT key, value FROM generated WHERE link_id = ? AND environment = ? AND resource_key = ?",
        linkId,
        environment,
        resourceKey,
      ).map((r) => [r.key, r.value]),
    );
  }
  putGenerated(
    linkId: string,
    environment: string,
    resourceKey: string,
    key: string,
    value: string,
  ): void {
    this.run(
      "INSERT OR REPLACE INTO generated (link_id, environment, resource_key, key, value) VALUES (?, ?, ?, ?, ?)",
      linkId,
      environment,
      resourceKey,
      key,
      value,
    );
  }

  connection(
    linkId: string,
    environment: string,
    resourceKey: string,
  ): { host: string; port: number; internalUrl: string } | undefined {
    return this.all(
      "SELECT * FROM connections WHERE link_id = ? AND environment = ? AND resource_key = ?",
      linkId,
      environment,
      resourceKey,
    ).map((r) => ({ host: str(r.host), port: num(r.port), internalUrl: str(r.internal_url) }))[0];
  }
  putConnection(
    linkId: string,
    environment: string,
    resourceKey: string,
    c: { host: string; port: number; internalUrl: string },
  ): void {
    this.run(
      "INSERT OR REPLACE INTO connections (link_id, environment, resource_key, host, port, internal_url) VALUES (?, ?, ?, ?, ?, ?)",
      linkId,
      environment,
      resourceKey,
      c.host,
      c.port,
      c.internalUrl,
    );
  }

  // domains ------------------------------------------------------------------
  private toDomain = (r: Row): DomainRecord => ({
    hostname: str(r.hostname),
    path: str(r.path),
    linkId: str(r.link_id),
    environment: str(r.environment),
    resourceKey: str(r.resource_key),
    serverId: str(r.server_id),
    hostPort: num(r.host_port),
  });
  domains(): DomainRecord[] {
    return this.all("SELECT * FROM domains ORDER BY hostname, path").map(this.toDomain);
  }
  putDomain(d: DomainRecord): void {
    this.run(
      "INSERT OR REPLACE INTO domains (hostname, path, link_id, environment, resource_key, server_id, host_port) VALUES (?, ?, ?, ?, ?, ?, ?)",
      d.hostname,
      d.path,
      d.linkId,
      d.environment,
      d.resourceKey,
      d.serverId,
      d.hostPort,
    );
  }
  deleteDomain(hostname: string, path: string): void {
    this.run("DELETE FROM domains WHERE hostname = ? AND path = ?", hostname, path);
  }

  // s3 -----------------------------------------------------------------------
  s3Storages(): Array<{
    name: string;
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secret: string;
    pathStyle: boolean;
  }> {
    return this.all("SELECT * FROM s3_storages ORDER BY name").map((r) => ({
      name: str(r.name),
      endpoint: str(r.endpoint),
      region: str(r.region),
      bucket: str(r.bucket),
      accessKeyId: str(r.access_key_id),
      secret: str(r.secret),
      pathStyle: num(r.path_style) === 1,
    }));
  }
  putS3Storage(s: {
    name: string;
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secret: string;
    pathStyle: boolean;
  }): void {
    this.run(
      "INSERT OR REPLACE INTO s3_storages (name, endpoint, region, bucket, access_key_id, secret, path_style) VALUES (?, ?, ?, ?, ?, ?, ?)",
      s.name,
      s.endpoint,
      s.region,
      s.bucket,
      s.accessKeyId,
      s.secret,
      s.pathStyle ? 1 : 0,
    );
  }
  deleteS3Storage(name: string): void {
    this.run("DELETE FROM s3_storages WHERE name = ?", name);
  }

  // ops ----------------------------------------------------------------------
  private toOp = (r: Row): OpRecord => ({
    id: str(r.id),
    revisionId: str(r.revision_id),
    resourceKey: str(r.resource_key),
    serverId: str(r.server_id),
    tag: str(r.tag),
    groupId: str(r.group_id),
    commandId: optStr(r.command_id) ?? null,
    state: str(r.state) as OpRecord["state"],
    next: optStr(r.next) ?? null,
    commitSha: str(r.commit_sha),
  });
  insertOp(op: OpRecord, now: number): void {
    this.run(
      `INSERT INTO ops (id, revision_id, resource_key, server_id, tag, group_id, command_id, state, next, commit_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      op.id,
      op.revisionId,
      op.resourceKey,
      op.serverId,
      op.tag,
      op.groupId,
      op.commandId,
      op.state,
      op.next,
      op.commitSha,
      now,
    );
  }
  setOp(id: string, patch: { state?: OpRecord["state"]; commandId?: string; next?: null }): void {
    if (patch.state !== undefined)
      this.run("UPDATE ops SET state = ? WHERE id = ?", patch.state, id);
    if (patch.commandId !== undefined) {
      this.run("UPDATE ops SET command_id = ? WHERE id = ?", patch.commandId, id);
    }
    if (patch.next !== undefined) this.run("UPDATE ops SET next = NULL WHERE id = ?", id);
  }
  opByCommand(commandId: string): OpRecord | undefined {
    return this.all("SELECT * FROM ops WHERE command_id = ?", commandId).map(this.toOp)[0];
  }
  /** Fallback when a report arrives before the command id was recorded. */
  pendingOp(revisionId: string, groupId: string, tag: string): OpRecord | undefined {
    return this.all(
      "SELECT * FROM ops WHERE revision_id = ? AND group_id = ? AND tag = ? AND command_id IS NULL ORDER BY created_at LIMIT 1",
      revisionId,
      groupId,
      tag,
    ).map(this.toOp)[0];
  }
  ops(revisionId: string): OpRecord[] {
    return this.all(
      "SELECT * FROM ops WHERE revision_id = ? ORDER BY created_at, rowid",
      revisionId,
    ).map(this.toOp);
  }

  putPendingApplied(
    revisionId: string,
    resourceKey: string,
    action: "deploy" | "remove" | "forget",
    record: AppliedRecord | null,
  ): void {
    this.run(
      "INSERT OR REPLACE INTO pending_applied (revision_id, resource_key, action, record) VALUES (?, ?, ?, ?)",
      revisionId,
      resourceKey,
      action,
      record === null ? null : JSON.stringify(record),
    );
  }
  pendingApplied(revisionId: string): Array<{
    resourceKey: string;
    action: "deploy" | "remove" | "forget";
    record: AppliedRecord | null;
  }> {
    return this.all("SELECT * FROM pending_applied WHERE revision_id = ?", revisionId).map((r) => ({
      resourceKey: str(r.resource_key),
      action: str(r.action) as "deploy" | "remove" | "forget",
      record: r.record === null ? null : (JSON.parse(str(r.record)) as AppliedRecord),
    }));
  }
  deletePendingApplied(revisionId: string, resourceKey?: string): void {
    if (resourceKey === undefined) {
      this.run("DELETE FROM pending_applied WHERE revision_id = ?", revisionId);
    } else {
      this.run(
        "DELETE FROM pending_applied WHERE revision_id = ? AND resource_key = ?",
        revisionId,
        resourceKey,
      );
    }
  }

  // backups ------------------------------------------------------------------
  private toBackup = (r: Row): BackupRecord => ({
    linkId: str(r.link_id),
    environment: str(r.environment),
    resourceKey: str(r.resource_key),
    idx: num(r.idx),
    frequency: str(r.frequency),
    s3Storage: str(r.s3_storage),
    nextRunAt: num(r.next_run_at),
  });
  backups(): BackupRecord[] {
    return this.all("SELECT * FROM backups ORDER BY next_run_at").map(this.toBackup);
  }
  replaceBackups(
    linkId: string,
    environment: string,
    resourceKey: string,
    rows: ReadonlyArray<BackupRecord>,
  ): void {
    this.run(
      "DELETE FROM backups WHERE link_id = ? AND environment = ? AND resource_key = ?",
      linkId,
      environment,
      resourceKey,
    );
    for (const b of rows) {
      this.run(
        "INSERT INTO backups (link_id, environment, resource_key, idx, frequency, s3_storage, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        b.linkId,
        b.environment,
        b.resourceKey,
        b.idx,
        b.frequency,
        b.s3Storage,
        b.nextRunAt,
      );
    }
  }
  setBackupNextRun(b: BackupRecord, nextRunAt: number): void {
    this.run(
      "UPDATE backups SET next_run_at = ? WHERE link_id = ? AND environment = ? AND resource_key = ? AND idx = ?",
      nextRunAt,
      b.linkId,
      b.environment,
      b.resourceKey,
      b.idx,
    );
  }
  earliestBackup(): number | null {
    const n = this.all<{ n: number | null }>("SELECT MIN(next_run_at) AS n FROM backups")[0]?.n;
    return n ?? null;
  }
  insertBackupRun(run: {
    commandId: string;
    linkId: string;
    environment: string;
    resourceKey: string;
    objectKey: string;
    createdAt: number;
  }): void {
    this.run(
      "INSERT OR REPLACE INTO backup_runs (command_id, link_id, environment, resource_key, object_key, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      run.commandId,
      run.linkId,
      run.environment,
      run.resourceKey,
      run.objectKey,
      run.createdAt,
    );
  }
  backupRun(
    commandId: string,
  ): { linkId: string; environment: string; resourceKey: string; objectKey: string } | undefined {
    return this.all("SELECT * FROM backup_runs WHERE command_id = ?", commandId).map((r) => ({
      linkId: str(r.link_id),
      environment: str(r.environment),
      resourceKey: str(r.resource_key),
      objectKey: str(r.object_key),
    }))[0];
  }
  deleteBackupRun(commandId: string): void {
    this.run("DELETE FROM backup_runs WHERE command_id = ?", commandId);
  }

  // templates ----------------------------------------------------------------
  template(slug: string): string | undefined {
    return this.all<{ entry: string }>("SELECT entry FROM templates WHERE slug = ?", slug)[0]
      ?.entry;
  }
  replaceTemplates(entries: ReadonlyArray<[string, string]>): void {
    this.run("DELETE FROM templates");
    for (const [slug, entry] of entries) {
      this.run("INSERT INTO templates (slug, entry) VALUES (?, ?)", slug, entry);
    }
  }
}

export const toRevisionSummary = (r: RevisionRecord): RevisionSummary => ({
  id: r.id,
  linkId: r.linkId,
  environment: r.environment,
  commitSha: r.commitSha,
  status: r.status,
  changes: r.changes,
  ...(r.error === undefined ? {} : { error: r.error }),
  createdAt: r.createdAt,
});
