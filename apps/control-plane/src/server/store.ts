/** SQLite tables of a ServerDO and the synchronous queries on them. */
import type { CommandTag, ErrorCode, ResultData } from "@clify/protocol";
import type { CommandRecord, CommandState } from "../contracts.ts";
import type { Storage } from "../lib/sql.ts";
import type { ActiveRow } from "./queue.ts";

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

/** Finished command records kept for `listCommands`. */
export const KEEP_FINISHED = 500;

// meta ----------------------------------------------------------------------

export type MetaKey =
  | "teamId"
  | "serverId"
  | "name"
  | "revoked"
  | "hostname"
  | "agentVersion"
  | "policyHash"
  | "os"
  | "kernel"
  | "podmanVersion"
  | "lastSeenAt"
  | "metrics"
  | "groups";

export const getMeta = (storage: Storage, key: MetaKey): string | undefined =>
  storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]
    ?.value;

export const allMeta = (storage: Storage): Partial<Record<MetaKey, string>> => {
  const out: Partial<Record<MetaKey, string>> = {};
  for (const row of storage.sql
    .exec<{ key: string; value: string }>("SELECT key, value FROM meta")
    .toArray()) {
    out[row.key as MetaKey] = row.value;
  }
  return out;
};

export const setMeta = (
  storage: Storage,
  values: Partial<Record<MetaKey, string | null>>,
): void => {
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined) {
      storage.sql.exec("DELETE FROM meta WHERE key = ?", key);
    } else {
      storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        key,
        value,
      );
    }
  }
};

// commands ------------------------------------------------------------------

type CommandRow = {
  seq: number;
  id: string;
  tag: string;
  group_id: string | null;
  revision_id: string | null;
  state: string;
  phase: string | null;
  timeout_sec: number;
  created_at: number;
  started_at: number | null;
  deadline_ms: number | null;
  finished_at: number | null;
  error_code: string | null;
  error_message: string | null;
  tail: string;
  data: string | null;
};

const RECORD_COLUMNS =
  "seq, id, tag, group_id, revision_id, state, phase, timeout_sec, created_at, started_at, deadline_ms, finished_at, error_code, error_message, tail, data";

export interface NewCommand {
  readonly id: string;
  readonly tag: CommandTag;
  readonly groupId: string | undefined;
  readonly revisionId: string | undefined;
  readonly payload: string;
  readonly timeoutSec: number;
  readonly createdAt: number;
}

export const insertCommand = (storage: Storage, c: NewCommand): void => {
  storage.sql.exec(
    `INSERT INTO commands (id, tag, group_id, revision_id, state, payload, timeout_sec, created_at)
     VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
    c.id,
    c.tag,
    c.groupId ?? null,
    c.revisionId ?? null,
    c.payload,
    c.timeoutSec,
    c.createdAt,
  );
};

export const activeRows = (storage: Storage): ReadonlyArray<ActiveRow> =>
  storage.sql
    .exec<{
      id: string;
      seq: number;
      tag: string;
      state: string;
      created_at: number;
      timeout_sec: number;
      deadline_ms: number | null;
    }>(
      `SELECT id, seq, tag, state, created_at, timeout_sec, deadline_ms FROM commands
       WHERE state IN ('queued', 'sent', 'running') ORDER BY seq`,
    )
    .toArray()
    .map((r) => ({
      id: r.id,
      seq: r.seq,
      tag: r.tag as CommandTag,
      state: r.state as ActiveRow["state"],
      createdAt: r.created_at,
      timeoutSec: r.timeout_sec,
      deadlineMs: r.deadline_ms,
    }));

export const commandState = (storage: Storage, id: string): CommandState | undefined =>
  storage.sql.exec<{ state: string }>("SELECT state FROM commands WHERE id = ?", id).toArray()[0]
    ?.state as CommandState | undefined;

export const queueLength = (storage: Storage): number =>
  storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM commands WHERE state = 'queued'").one()
    .n;

export const markSent = (storage: Storage, id: string, now: number, deadlineMs: number): void => {
  storage.sql.exec(
    "UPDATE commands SET state = 'sent', started_at = ?, deadline_ms = ? WHERE id = ? AND state = 'queued'",
    now,
    deadlineMs,
    id,
  );
};

export const revertToQueued = (storage: Storage, id: string): void => {
  storage.sql.exec(
    "UPDATE commands SET state = 'queued', started_at = NULL, deadline_ms = NULL WHERE id = ? AND state = 'sent'",
    id,
  );
};

export const markRunning = (storage: Storage, id: string, phase: string): void => {
  storage.sql.exec(
    "UPDATE commands SET state = 'running', phase = ? WHERE id = ? AND state = 'sent'",
    phase,
    id,
  );
};

export const payloadOf = (storage: Storage, id: string): string | null =>
  storage.sql
    .exec<{ payload: string | null }>("SELECT payload FROM commands WHERE id = ?", id)
    .toArray()[0]?.payload ?? null;

/** Command payloads hold secrets, so they are dropped once the agent has them. */
export const clearPayload = (storage: Storage, id: string): void => {
  storage.sql.exec("UPDATE commands SET payload = NULL WHERE id = ?", id);
};

export interface Finish {
  readonly state: Extract<CommandState, "succeeded" | "failed" | "cancelled">;
  readonly phase: string | undefined;
  readonly error: { readonly code: ErrorCode; readonly message: string } | undefined;
  readonly tail: ReadonlyArray<string>;
  /** Kept only for commands whose result is read back (logs, health, commandLog). */
  readonly data: ResultData | undefined;
  readonly finishedAt: number;
}

/** Returns false when the command was not active (unknown or already finished). */
export const finishCommand = (storage: Storage, id: string, f: Finish): boolean => {
  const updated = storage.sql.exec<{ id: string }>(
    `UPDATE commands SET state = ?, phase = coalesce(?, phase), error_code = ?, error_message = ?,
       tail = ?, data = ?, finished_at = ?, payload = NULL
     WHERE id = ? AND state IN ('queued', 'sent', 'running') RETURNING id`,
    f.state,
    f.phase ?? null,
    f.error?.code ?? null,
    f.error?.message ?? null,
    JSON.stringify(f.tail),
    f.data === undefined ? null : JSON.stringify(f.data),
    f.finishedAt,
    id,
  );
  if (updated.toArray().length === 0) return false;
  storage.sql.exec(
    `DELETE FROM commands WHERE state IN ('succeeded', 'failed', 'cancelled') AND seq <= (
       SELECT seq FROM commands WHERE state IN ('succeeded', 'failed', 'cancelled')
       ORDER BY seq DESC LIMIT 1 OFFSET ?)`,
    KEEP_FINISHED,
  );
  return true;
};

const toRecord = (r: CommandRow, livePhase: string | undefined): CommandRecord => {
  const phase = livePhase ?? r.phase ?? undefined;
  return {
    id: r.id,
    tag: r.tag as CommandTag,
    state: r.state as CommandState,
    tail: JSON.parse(r.tail) as ReadonlyArray<string>,
    createdAt: r.created_at,
    ...(r.group_id !== null ? { groupId: r.group_id } : {}),
    ...(r.revision_id !== null ? { revisionId: r.revision_id } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(r.error_code !== null
      ? { error: { code: r.error_code as ErrorCode, message: r.error_message ?? "" } }
      : {}),
    ...(r.started_at !== null ? { startedAt: r.started_at } : {}),
    ...(r.finished_at !== null ? { finishedAt: r.finished_at } : {}),
    ...(r.data !== null ? { data: JSON.parse(r.data) as ResultData } : {}),
  };
};

export const getRecord = (
  storage: Storage,
  id: string,
  phases: ReadonlyMap<string, string>,
): CommandRecord | null => {
  const row = storage.sql
    .exec<CommandRow>(`SELECT ${RECORD_COLUMNS} FROM commands WHERE id = ?`, id)
    .toArray()[0];
  return row ? toRecord(row, phases.get(row.id)) : null;
};

export const listRecords = (
  storage: Storage,
  limit: number,
  phases: ReadonlyMap<string, string>,
): ReadonlyArray<CommandRecord> =>
  storage.sql
    .exec<CommandRow>(`SELECT ${RECORD_COLUMNS} FROM commands ORDER BY seq DESC LIMIT ?`, limit)
    .toArray()
    .map((r) => toRecord(r, phases.get(r.id)));

/** Context a report to the team needs, read once when a command finishes. */
export const reportContext = (
  storage: Storage,
  id: string,
): {
  tag: CommandTag;
  groupId: string | null;
  revisionId: string | null;
  createdAt: number;
  startedAt: number | null;
} | null => {
  const r = storage.sql
    .exec<{
      tag: string;
      group_id: string | null;
      revision_id: string | null;
      created_at: number;
      started_at: number | null;
    }>("SELECT tag, group_id, revision_id, created_at, started_at FROM commands WHERE id = ?", id)
    .toArray()[0];
  return r
    ? {
        tag: r.tag as CommandTag,
        groupId: r.group_id,
        revisionId: r.revision_id,
        createdAt: r.created_at,
        startedAt: r.started_at,
      }
    : null;
};

// outbox --------------------------------------------------------------------

export const pushOutbox = (storage: Storage, kind: string, payload: unknown): void => {
  storage.sql.exec(
    "INSERT INTO outbox (kind, payload) VALUES (?, ?)",
    kind,
    JSON.stringify(payload),
  );
};

export const firstOutbox = (
  storage: Storage,
): { seq: number; kind: string; payload: string } | undefined =>
  storage.sql
    .exec<{ seq: number; kind: string; payload: string }>(
      "SELECT seq, kind, payload FROM outbox ORDER BY seq LIMIT 1",
    )
    .toArray()[0];

export const deleteOutbox = (storage: Storage, seq: number): void => {
  storage.sql.exec("DELETE FROM outbox WHERE seq = ?", seq);
};

export const outboxSize = (storage: Storage): number =>
  storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM outbox").one().n;
