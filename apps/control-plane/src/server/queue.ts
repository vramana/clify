/**
 * Pure scheduling rules for the server command queue. No storage, no clock: callers pass
 * the active rows (queued, sent, running) and the current time.
 */
import type { CommandTag } from "@clify/protocol";
import type { CommandState } from "../contracts.ts";

/** Commands that skip the serial queue and are sent as soon as the agent is connected. */
const IMMEDIATE: ReadonlySet<CommandTag> = new Set<CommandTag>(["logs", "health", "commandLog"]);

export const isImmediate = (tag: CommandTag): boolean => IMMEDIATE.has(tag);

/** Serial commands that were never sent fail after a day. */
export const QUEUED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ActiveRow {
  readonly id: string;
  readonly seq: number;
  readonly tag: CommandTag;
  readonly state: Extract<CommandState, "queued" | "sent" | "running">;
  readonly createdAt: number;
  readonly timeoutSec: number;
  readonly deadlineMs: number | null;
}

/**
 * When a queued command gives up waiting to be sent. Immediate commands are only useful
 * soon after they are asked for, so they wait at most their own timeout.
 */
export const queueExpiry = (row: ActiveRow): number =>
  row.createdAt + (isImmediate(row.tag) ? row.timeoutSec * 1000 : QUEUED_MAX_AGE_MS);

const bySeq = (a: ActiveRow, b: ActiveRow) => a.seq - b.seq;

/** Commands to send now: every queued immediate command, plus the oldest serial one if none is in flight. */
export const nextToSend = (rows: ReadonlyArray<ActiveRow>): ReadonlyArray<ActiveRow> => {
  const sorted = [...rows].sort(bySeq);
  const picks = sorted.filter((r) => r.state === "queued" && isImmediate(r.tag));
  const serialBusy = sorted.some((r) => r.state !== "queued" && !isImmediate(r.tag));
  if (!serialBusy) {
    const serial = sorted.find((r) => r.state === "queued" && !isImmediate(r.tag));
    if (serial) picks.push(serial);
  }
  return picks.sort(bySeq);
};

export const expired = (
  rows: ReadonlyArray<ActiveRow>,
  now: number,
): { readonly timedOut: ReadonlyArray<ActiveRow>; readonly stale: ReadonlyArray<ActiveRow> } => ({
  timedOut: rows.filter(
    (r) => r.state !== "queued" && r.deadlineMs !== null && r.deadlineMs <= now,
  ),
  stale: rows.filter((r) => r.state === "queued" && queueExpiry(r) <= now),
});

/** The one alarm time: earliest deadline of an in-flight command or expiry of a queued one. */
export const nextAlarm = (rows: ReadonlyArray<ActiveRow>): number | null => {
  let at: number | null = null;
  for (const r of rows) {
    const t = r.state === "queued" ? queueExpiry(r) : r.deadlineMs;
    if (t !== null && (at === null || t < at)) at = t;
  }
  return at;
};

/**
 * After the agent says hello: in-flight commands it does not report as running were lost,
 * and commands it is running that we no longer track should be cancelled.
 */
export const reconcile = (
  rows: ReadonlyArray<ActiveRow>,
  running: ReadonlyArray<string>,
): { readonly lost: ReadonlyArray<ActiveRow>; readonly orphans: ReadonlyArray<string> } => {
  const runningSet = new Set(running);
  const inFlight = rows.filter((r) => r.state !== "queued");
  const inFlightIds = new Set(inFlight.map((r) => r.id));
  return {
    lost: inFlight.filter((r) => !runningSet.has(r.id)),
    orphans: running.filter((id) => !inFlightIds.has(id)),
  };
};
