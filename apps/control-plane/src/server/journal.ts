/**
 * The command journal: every command of a server, from enqueue to its finished record.
 *
 * Lifecycle: queued → sent → running → succeeded | failed | cancelled. A sent command whose
 * frame could not be written goes back to queued. Only active (queued, sent, running)
 * commands move; calls for unknown or finished commands do nothing.
 *
 * The journal owns the `commands` table and these rules:
 * - Scheduling: serial commands go out one at a time, oldest first; immediate commands
 *   (logs, health, commandLog) skip the queue.
 * - Deadlines: an in-flight command fails after its timeout; a queued one gives up after a
 *   day, or after its own timeout if it is immediate.
 * - Payloads hold secrets and are dropped once the agent has them, or when a command ends.
 * - Finishing a command queues its report in the outbox in the same transaction.
 * - Only the newest `KEEP_FINISHED` finished records are kept.
 */
import type { CommandTag, ErrorCode, ResultData } from "@clify/protocol";
import type { CommandRecord, CommandReport, CommandState } from "../contracts.ts";
import type { Storage } from "../lib/sql.ts";
import type { Outbox } from "./outbox.ts";

/** Finished command records kept for `list`. */
export const KEEP_FINISHED = 500;
/** Lines of output kept per command. */
export const MAX_TAIL = 200;
/** Serial commands that were never sent fail after a day. */
export const QUEUED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Commands that skip the serial queue and are sent as soon as the agent is connected. */
const IMMEDIATE: ReadonlySet<CommandTag> = new Set<CommandTag>(["logs", "health", "commandLog"]);
/** Commands whose result data callers read back through `get`. */
const READ_BACK: ReadonlySet<CommandTag> = IMMEDIATE;

export interface NewCommand {
  readonly id: string;
  readonly tag: CommandTag;
  readonly groupId: string | undefined;
  readonly revisionId: string | undefined;
  /** Sealed command; dropped once the agent has it. */
  readonly payload: string;
  readonly timeoutSec: number;
}

/** A command marked sent by `claim`. `payload` is null if it was lost. */
export interface Claim {
  readonly id: string;
  readonly deadlineMs: number;
  readonly payload: string | null;
}

/** How a command ended. `error.code` "cancelled" finishes it as cancelled, others as failed. */
export type Outcome =
  | { readonly ok: true; readonly tail: ReadonlyArray<string>; readonly data: ResultData }
  | {
      readonly ok: false;
      readonly error: { readonly code: ErrorCode; readonly message: string };
      readonly tail?: ReadonlyArray<string>;
      readonly data?: ResultData;
    };

export interface Journal {
  /** Adds a queued command. */
  readonly enqueue: (command: NewCommand) => void;
  /** Marks sent, with a deadline, every command that may go to the agent now. */
  readonly claim: () => ReadonlyArray<Claim>;
  /**
   * Gives a claimed command to the agent if it is still sent (another event may have
   * finished it meanwhile). When `send` fails the command is queued again.
   */
  readonly handOver: (id: string, send: () => boolean) => void;
  /** Agent progress: a sent command becomes running; the latest phase is kept in memory. */
  readonly progress: (id: string, phase: string) => void;
  /** Finishes an active command and queues its report. False if it was not active. */
  readonly finish: (id: string, outcome: Outcome) => boolean;
  /**
   * Cancels a queued command at once. An in-flight one is left to the agent, which answers
   * with a cancelled result, unless `askAgent` fails. False if the command was not active.
   */
  readonly cancel: (id: string, askAgent: () => boolean) => boolean;
  /** Fails commands past their deadline. Returns those the agent may still be running. */
  readonly expire: () => ReadonlyArray<string>;
  /**
   * After the agent says hello with the ids it is running: in-flight commands it does not
   * run were lost and fail. Returns the ids it runs that the journal does not track.
   */
  readonly reconcile: (running: ReadonlyArray<string>) => ReadonlyArray<string>;
  /** Earliest deadline of an in-flight command or expiry of a queued one. */
  readonly nextAlarm: () => number | null;
  readonly queueLength: () => number;
  readonly get: (id: string) => CommandRecord | null;
  /** Newest first. `limit` is clamped to 1..KEEP_FINISHED; a non-integer gives 50. */
  readonly list: (limit: number) => ReadonlyArray<CommandRecord>;
}

// ---------------------------------------------------------------------------
// Scheduling rules over the active rows
// ---------------------------------------------------------------------------

interface ActiveRow {
  readonly id: string;
  readonly seq: number;
  readonly tag: CommandTag;
  readonly state: Extract<CommandState, "queued" | "sent" | "running">;
  readonly createdAt: number;
  readonly timeoutSec: number;
  readonly deadlineMs: number | null;
}

const isImmediate = (tag: CommandTag): boolean => IMMEDIATE.has(tag);

/** Immediate commands are only useful soon after they are asked for. */
const queueExpiry = (row: ActiveRow): number =>
  row.createdAt + (isImmediate(row.tag) ? row.timeoutSec * 1000 : QUEUED_MAX_AGE_MS);

/** Rows are in seq order. Every queued immediate command, plus the oldest serial one if none is in flight. */
const toSend = (rows: ReadonlyArray<ActiveRow>): ReadonlyArray<ActiveRow> => {
  const serialBusy = rows.some((r) => r.state !== "queued" && !isImmediate(r.tag));
  const serial = serialBusy
    ? undefined
    : rows.find((r) => r.state === "queued" && !isImmediate(r.tag));
  return rows.filter((r) => r.state === "queued" && (isImmediate(r.tag) || r === serial));
};

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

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

const ACTIVE = "state IN ('queued', 'sent', 'running')";
const FINISHED = "state IN ('succeeded', 'failed', 'cancelled')";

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

const none: ResultData = { _tag: "none" };

const failure = (code: ErrorCode, message: string): Outcome => ({
  ok: false,
  error: { code, message },
});

// ---------------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------------

export const makeJournal = (
  storage: Storage,
  deps: {
    readonly outbox: Outbox;
    /** Latest progress phase of in-flight commands. Lost on hibernation. */
    readonly phases: Map<string, string>;
    readonly now: () => number;
  },
): Journal => {
  const { sql } = storage;
  const { outbox, phases, now } = deps;

  const active = (): ReadonlyArray<ActiveRow> =>
    sql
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
         WHERE ${ACTIVE} ORDER BY seq`,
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

  const stateOf = (id: string): CommandState | undefined =>
    sql.exec<{ state: string }>("SELECT state FROM commands WHERE id = ?", id).toArray()[0]
      ?.state as CommandState | undefined;

  const finish = (id: string, outcome: Outcome): boolean => {
    const ctx = sql
      .exec<{
        tag: string;
        group_id: string | null;
        revision_id: string | null;
        created_at: number;
        started_at: number | null;
      }>("SELECT tag, group_id, revision_id, created_at, started_at FROM commands WHERE id = ?", id)
      .toArray()[0];
    if (!ctx) return false;
    const tag = ctx.tag as CommandTag;
    const finishedAt = now();
    const tail = (outcome.tail ?? []).slice(-MAX_TAIL);
    const data = outcome.data ?? none;
    const error = outcome.ok ? undefined : outcome.error;
    const state = !error ? "succeeded" : error.code === "cancelled" ? "cancelled" : "failed";
    const done = storage.transactionSync(() => {
      const updated = sql.exec<{ id: string }>(
        `UPDATE commands SET state = ?, phase = coalesce(?, phase), error_code = ?, error_message = ?,
           tail = ?, data = ?, finished_at = ?, payload = NULL
         WHERE id = ? AND ${ACTIVE} RETURNING id`,
        state,
        phases.get(id) ?? null,
        error?.code ?? null,
        error?.message ?? null,
        JSON.stringify(tail),
        READ_BACK.has(tag) ? JSON.stringify(data) : null,
        finishedAt,
        id,
      );
      if (updated.toArray().length === 0) return false;
      sql.exec(
        `DELETE FROM commands WHERE ${FINISHED} AND seq <= (
           SELECT seq FROM commands WHERE ${FINISHED} ORDER BY seq DESC LIMIT 1 OFFSET ?)`,
        KEEP_FINISHED,
      );
      const report: CommandReport = {
        commandId: id,
        tag,
        ok: state === "succeeded",
        tail,
        data,
        startedAt: ctx.started_at ?? ctx.created_at,
        finishedAt,
        ...(ctx.group_id !== null ? { groupId: ctx.group_id } : {}),
        ...(ctx.revision_id !== null ? { revisionId: ctx.revision_id } : {}),
        ...(error ? { error } : {}),
      };
      outbox.push({ kind: "finished", report });
      return true;
    });
    phases.delete(id);
    return done;
  };

  return {
    enqueue: (c) => {
      sql.exec(
        `INSERT INTO commands (id, tag, group_id, revision_id, state, payload, timeout_sec, created_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
        c.id,
        c.tag,
        c.groupId ?? null,
        c.revisionId ?? null,
        c.payload,
        c.timeoutSec,
        now(),
      );
    },

    // Synchronous, so a concurrent pump cannot claim the same commands.
    claim: () =>
      storage.transactionSync(() => {
        const at = now();
        return toSend(active()).map((row) => {
          const deadlineMs = at + row.timeoutSec * 1000;
          sql.exec(
            "UPDATE commands SET state = 'sent', started_at = ?, deadline_ms = ? WHERE id = ? AND state = 'queued'",
            at,
            deadlineMs,
            row.id,
          );
          const payload =
            sql
              .exec<{ payload: string | null }>("SELECT payload FROM commands WHERE id = ?", row.id)
              .toArray()[0]?.payload ?? null;
          return { id: row.id, deadlineMs, payload };
        });
      }),

    handOver: (id, send) => {
      if (stateOf(id) !== "sent") return;
      if (send()) {
        sql.exec("UPDATE commands SET payload = NULL WHERE id = ?", id);
      } else {
        sql.exec(
          "UPDATE commands SET state = 'queued', started_at = NULL, deadline_ms = NULL WHERE id = ? AND state = 'sent'",
          id,
        );
      }
    },

    progress: (id, phase) => {
      const state = stateOf(id);
      if (state === "sent") {
        sql.exec(
          "UPDATE commands SET state = 'running', phase = ? WHERE id = ? AND state = 'sent'",
          phase,
          id,
        );
      }
      if (state === "sent" || state === "running") phases.set(id, phase);
    },

    finish,

    cancel: (id, askAgent) => {
      const state = stateOf(id);
      if (state === "queued") {
        finish(id, failure("cancelled", "cancelled"));
      } else if (state === "sent" || state === "running") {
        if (!askAgent()) finish(id, failure("cancelled", "cancelled"));
      } else {
        return false;
      }
      return true;
    },

    expire: () => {
      const at = now();
      const rows = active();
      const timedOut = rows.filter(
        (r) => r.state !== "queued" && r.deadlineMs !== null && r.deadlineMs <= at,
      );
      const stale = rows.filter((r) => r.state === "queued" && queueExpiry(r) <= at);
      const toCancel = timedOut
        .filter((r) => finish(r.id, failure("timeout", `no result within ${r.timeoutSec}s`)))
        .map((r) => r.id);
      for (const r of stale) finish(r.id, failure("timeout", "agent was not connected"));
      return toCancel;
    },

    reconcile: (running) => {
      const runningSet = new Set(running);
      const inFlight = active().filter((r) => r.state !== "queued");
      for (const r of inFlight) {
        if (!runningSet.has(r.id)) finish(r.id, failure("failed", "agent restarted"));
      }
      const tracked = new Set(inFlight.map((r) => r.id));
      return running.filter((id) => !tracked.has(id));
    },

    nextAlarm: () => {
      let at: number | null = null;
      for (const r of active()) {
        const t = r.state === "queued" ? queueExpiry(r) : r.deadlineMs;
        if (t !== null && (at === null || t < at)) at = t;
      }
      return at;
    },

    queueLength: () =>
      sql.exec<{ n: number }>("SELECT count(*) AS n FROM commands WHERE state = 'queued'").one().n,

    get: (id) => {
      const row = sql
        .exec<CommandRow>(`SELECT ${RECORD_COLUMNS} FROM commands WHERE id = ?`, id)
        .toArray()[0];
      return row ? toRecord(row, phases.get(row.id)) : null;
    },

    list: (limit) => {
      const n = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), KEEP_FINISHED) : 50;
      return sql
        .exec<CommandRow>(`SELECT ${RECORD_COLUMNS} FROM commands ORDER BY seq DESC LIMIT ?`, n)
        .toArray()
        .map((r) => toRecord(r, phases.get(r.id)));
    },
  };
};
