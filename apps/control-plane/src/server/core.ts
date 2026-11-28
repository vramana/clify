/**
 * The ServerDO state machine: agent frames, the serial command queue, deadlines and team
 * reports. Everything goes through the services in ./services.ts, so it runs on bun:sqlite
 * in tests and on Durable Object storage in workerd.
 */
import { Effect, Result, Schema } from "effect";
import {
  Command,
  decodeAgentFrame,
  encodeServerFrame,
  PROTOCOL_VERSION,
  type AgentEvent,
  type ErrorCode,
  type GroupState,
  type Heartbeat,
  type Hello,
  type Metrics,
  type Result as ResultFrame,
  type ResultData,
} from "@clify/protocol";
import type {
  CommandRecord,
  CommandReport,
  PortAssignment,
  PortRequest,
  ServerStatus,
} from "../contracts.ts";
import type { Storage } from "../lib/sql.ts";
import { groupsSignature, HEARTBEAT_SEC, shouldPersist } from "./heartbeat.ts";
import * as Ports from "./ports.ts";
import { expired, nextAlarm, nextToSend, reconcile } from "./queue.ts";
import {
  AgentLink,
  AlarmClock,
  CommandIds,
  type LinkState,
  type Memory,
  type Outgoing,
  Sealer,
  ServerClock,
  ServerMemory,
  ServerStorage,
  Team,
} from "./services.ts";
import * as Store from "./store.ts";

/** Consecutive undecodable frames after which the socket is closed. */
export const MAX_GARBAGE = 20;
export const MAX_TAIL = 200;

export const CloseCode = {
  replaced: 4000,
  revoked: 4001,
  removed: 4002,
  garbage: 1008,
} as const;

export class InvalidCommand extends Schema.TaggedError<InvalidCommand>()("InvalidCommand", {
  message: Schema.String,
}) {}

const EnqueueRequestSchema = Schema.Struct({
  command: Command,
  groupId: Schema.optionalKey(Schema.String),
  revisionId: Schema.optionalKey(Schema.String),
  timeoutSec: Schema.Int.check(Schema.isGreaterThan(0)),
});

const CommandJson = Schema.fromJsonString(Command);
const encodeCommand = Schema.encodeSync(CommandJson);
const decodeCommand = Schema.decodeUnknownResult(CommandJson);

const payloadAad = (commandId: string) => `server:command:${commandId}`;

const cancelFrame = (id: string) => encodeServerFrame({ v: PROTOCOL_VERSION, type: "cancel", id });

// ---------------------------------------------------------------------------
// Finishing commands
// ---------------------------------------------------------------------------

interface Outcome {
  readonly state: "succeeded" | "failed" | "cancelled";
  readonly error?: { readonly code: ErrorCode; readonly message: string };
  readonly tail: ReadonlyArray<string>;
  readonly data: ResultData;
}

const none: ResultData = { _tag: "none" };

const failure = (code: ErrorCode, message: string): Outcome => ({
  state: code === "cancelled" ? "cancelled" : "failed",
  error: { code, message },
  tail: [],
  data: none,
});

/** Commands whose result data callers read back through `command()`. */
const READ_BACK: ReadonlySet<string> = new Set(["logs", "health", "commandLog"]);

/** Finishes an active command and queues its report. False if it was not active. */
const finishAndReport = (
  storage: Storage,
  memory: Memory,
  id: string,
  outcome: Outcome,
  now: number,
): boolean => {
  const ctx = Store.reportContext(storage, id);
  if (!ctx) return false;
  const tail = outcome.tail.slice(-MAX_TAIL);
  const done = storage.transactionSync(() => {
    const finished = Store.finishCommand(storage, id, {
      state: outcome.state,
      phase: memory.phases.get(id),
      error: outcome.error,
      tail,
      data: READ_BACK.has(ctx.tag) ? outcome.data : undefined,
      finishedAt: now,
    });
    if (!finished) return false;
    const report: CommandReport = {
      commandId: id,
      tag: ctx.tag,
      ok: outcome.state === "succeeded",
      tail,
      data: outcome.data,
      startedAt: ctx.startedAt ?? ctx.createdAt,
      finishedAt: now,
      ...(ctx.groupId !== null ? { groupId: ctx.groupId } : {}),
      ...(ctx.revisionId !== null ? { revisionId: ctx.revisionId } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    Store.pushOutbox(storage, "finished", { kind: "finished", report } satisfies Outgoing);
    return true;
  });
  memory.phases.delete(id);
  if (done) memory.outboxPending = true;
  return done;
};

// ---------------------------------------------------------------------------
// Pump: expire, dispatch, alarm, report
// ---------------------------------------------------------------------------

const expire = Effect.fnUntraced(function* () {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  const { timedOut, stale } = expired(Store.activeRows(storage), now);
  for (const row of timedOut) {
    const message = `no result within ${row.timeoutSec}s`;
    if (finishAndReport(storage, memory, row.id, failure("timeout", message), now)) {
      link.send(cancelFrame(row.id));
    }
  }
  for (const row of stale) {
    finishAndReport(storage, memory, row.id, failure("timeout", "agent was not connected"), now);
  }
});

const dispatch = Effect.fnUntraced(function* () {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const link = yield* AgentLink;
  const sealer = yield* Sealer;
  const now = (yield* ServerClock).now();
  if (!link.state()?.ready) return;

  // Claim synchronously so a concurrent pump cannot pick the same commands.
  const claimed = storage.transactionSync(() =>
    nextToSend(Store.activeRows(storage)).map((row) => {
      const deadlineMs = now + row.timeoutSec * 1000;
      Store.markSent(storage, row.id, now, deadlineMs);
      return { id: row.id, deadlineMs, payload: Store.payloadOf(storage, row.id) };
    }),
  );

  for (const c of claimed) {
    if (c.payload === null) {
      finishAndReport(storage, memory, c.id, failure("invalid", "command payload missing"), now);
      continue;
    }
    const opened = yield* Effect.result(sealer.open(c.payload, payloadAad(c.id)));
    const command = Result.isSuccess(opened) ? decodeCommand(opened.success) : null;
    if (command === null || Result.isFailure(command)) {
      yield* Effect.logError("cannot read stored command", c.id);
      finishAndReport(storage, memory, c.id, failure("invalid", "stored command unreadable"), now);
      continue;
    }
    // Another event may have finished it (hello reconcile, cancel) while decrypting.
    if (Store.commandState(storage, c.id) !== "sent") continue;
    const frame = encodeServerFrame({
      v: PROTOCOL_VERSION,
      type: "command",
      id: c.id,
      deadlineMs: c.deadlineMs,
      command: command.success,
    });
    if (link.send(frame)) Store.clearPayload(storage, c.id);
    else Store.revertToQueued(storage, c.id);
  }
});

const reschedule = Effect.fnUntraced(function* () {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const alarm = yield* AlarmClock;
  const at = nextAlarm(Store.activeRows(storage));
  if (memory.alarmAt === undefined) memory.alarmAt = yield* alarm.get();
  if (at !== memory.alarmAt) {
    yield* alarm.set(at);
    memory.alarmAt = at;
  }
});

/** Delivers queued reports to the TeamDO in order. Stops at the first failure; retried on the next pump or frame. */
export const flush = Effect.fnUntraced(function* () {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const team = yield* Team;
  if (memory.flushing || memory.outboxPending === false) return;
  const teamId = Store.getMeta(storage, "teamId");
  const serverId = Store.getMeta(storage, "serverId");
  if (!teamId || !serverId) return;
  memory.flushing = true;
  yield* Effect.gen(function* () {
    while (true) {
      const row = Store.firstOutbox(storage);
      if (!row) {
        memory.outboxPending = false;
        return;
      }
      const delivered = yield* Effect.result(
        team.deliver(teamId, serverId, JSON.parse(row.payload) as Outgoing),
      );
      if (Result.isFailure(delivered)) {
        yield* Effect.logWarning("team report failed, will retry", delivered.failure.message);
        return;
      }
      Store.deleteOutbox(storage, row.seq);
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        memory.flushing = false;
      }),
    ),
  );
});

export const pump = Effect.fn("ServerCore.pump")(function* () {
  yield* expire();
  yield* dispatch();
  yield* reschedule();
  yield* flush();
});

// ---------------------------------------------------------------------------
// Agent frames
// ---------------------------------------------------------------------------

const onHello = Effect.fnUntraced(function* (frame: Hello) {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  storage.transactionSync(() =>
    Store.setMeta(storage, {
      hostname: frame.hostname,
      agentVersion: frame.agentVersion,
      policyHash: frame.policyHash,
      os: frame.os,
      kernel: frame.kernel,
      podmanVersion: frame.podmanVersion,
      lastSeenAt: String(now),
    }),
  );
  link.send(
    encodeServerFrame({
      v: PROTOCOL_VERSION,
      type: "welcome",
      serverId: Store.getMeta(storage, "serverId") ?? "",
      heartbeatSec: HEARTBEAT_SEC,
    }),
  );
  const { lost, orphans } = reconcile(Store.activeRows(storage), frame.running);
  for (const row of lost) {
    finishAndReport(storage, memory, row.id, failure("failed", "agent restarted"), now);
  }
  for (const id of orphans) link.send(cancelFrame(id));
  Store.pushOutbox(storage, "online", {
    kind: "online",
    info: {
      hostname: frame.hostname,
      agentVersion: frame.agentVersion,
      policyHash: frame.policyHash,
    },
  } satisfies Outgoing);
  memory.outboxPending = true;
  const state = link.state();
  if (state) link.setState({ ...state, ready: true });
  yield* pump();
});

const onHeartbeat = Effect.fnUntraced(function* (frame: Heartbeat) {
  const storage = yield* ServerStorage;
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  const state = link.state();
  if (!state) return;
  const sig = groupsSignature(frame.groups);
  const persist = shouldPersist(state, sig, now);
  if (persist) {
    storage.transactionSync(() =>
      Store.setMeta(storage, {
        lastSeenAt: String(now),
        metrics: JSON.stringify(frame.metrics),
        groups: JSON.stringify(frame.groups),
      }),
    );
  }
  link.setState({
    ...state,
    metrics: frame.metrics,
    ...(persist ? { savedAt: now, savedSig: sig } : {}),
  });
  yield* flush();
});

const onProgress = Effect.fnUntraced(function* (id: string, phase: string) {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const state = Store.commandState(storage, id);
  if (state === "sent") Store.markRunning(storage, id, phase);
  if (state === "sent" || state === "running") memory.phases.set(id, phase);
});

const onResult = Effect.fnUntraced(function* (frame: ResultFrame) {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const now = (yield* ServerClock).now();
  const outcome: Outcome = frame.ok
    ? { state: "succeeded", tail: frame.tail, data: frame.data }
    : {
        state: frame.error?.code === "cancelled" ? "cancelled" : "failed",
        error: frame.error ?? { code: "failed", message: "command failed" },
        tail: frame.tail,
        data: frame.data,
      };
  if (!finishAndReport(storage, memory, frame.id, outcome, now)) {
    yield* Effect.logDebug("result for a command that is not active", frame.id);
  }
  yield* pump();
});

const onEvent = Effect.fnUntraced(function* (event: AgentEvent) {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  Store.pushOutbox(storage, "event", { kind: "event", event } satisfies Outgoing);
  memory.outboxPending = true;
  yield* flush();
});

export const onMessage = Effect.fn("ServerCore.onMessage")(function* (
  message: string | ArrayBuffer,
) {
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  const state = link.state();
  if (!state) return;
  const decoded = typeof message === "string" ? decodeAgentFrame(message) : null;
  if (decoded === null || Result.isFailure(decoded)) {
    const garbage = state.garbage + 1;
    yield* Effect.logWarning(
      "ignoring invalid agent frame",
      decoded === null ? "binary frame" : decoded.failure.message,
    );
    link.setState({ ...state, garbage });
    if (garbage >= MAX_GARBAGE) link.close(CloseCode.garbage, "too many invalid frames");
    return;
  }
  link.setState({ ...state, garbage: 0, lastSeenAt: now });
  const frame = decoded.success;
  switch (frame.type) {
    case "hello":
      return yield* onHello(frame);
    case "heartbeat":
      return yield* onHeartbeat(frame);
    case "progress":
      return yield* onProgress(frame.id, frame.phase);
    case "result":
      return yield* onResult(frame);
    case "event":
      return yield* onEvent(frame);
  }
});

/** Called with the attachment of a socket that closed; keeps its last-seen time across hibernation. */
export const onClose = Effect.fn("ServerCore.onClose")(function* (closed: LinkState | null) {
  const storage = yield* ServerStorage;
  if (
    !closed?.lastSeenAt ||
    (closed.savedAt !== undefined && closed.lastSeenAt <= closed.savedAt) ||
    // destroy() closes the socket after wiping storage; don't recreate state.
    Store.getMeta(storage, "serverId") === undefined
  ) {
    return;
  }
  Store.setMeta(storage, {
    lastSeenAt: String(closed.lastSeenAt),
    ...(closed.metrics ? { metrics: JSON.stringify(closed.metrics) } : {}),
  });
});

// ---------------------------------------------------------------------------
// Connection admission and lifecycle
// ---------------------------------------------------------------------------

export const init = Effect.fn("ServerCore.init")(function* (input: {
  teamId: string;
  serverId: string;
  name: string;
}) {
  const storage = yield* ServerStorage;
  storage.transactionSync(() =>
    Store.setMeta(storage, {
      teamId: input.teamId,
      serverId: input.serverId,
      name: input.name,
      revoked: null,
    }),
  );
});

/** A new agent token was issued by enrollment: accept connections again. */
export const markEnrolled = Effect.fn("ServerCore.markEnrolled")(function* () {
  const storage = yield* ServerStorage;
  Store.setMeta(storage, { revoked: null });
});

export type Admission = "ok" | "revoked" | "mismatch";

export const admit = Effect.fn("ServerCore.admit")(function* (ids: {
  serverId: string;
  teamId: string;
}) {
  const storage = yield* ServerStorage;
  const meta = Store.allMeta(storage);
  if (
    (meta.serverId && meta.serverId !== ids.serverId) ||
    (meta.teamId && meta.teamId !== ids.teamId)
  ) {
    return "mismatch" as Admission;
  }
  if (meta.revoked) return "revoked" as Admission;
  if (!meta.serverId || !meta.teamId) {
    Store.setMeta(storage, { serverId: ids.serverId, teamId: ids.teamId });
  }
  return "ok" as Admission;
});

export const revoke = Effect.fn("ServerCore.revoke")(function* () {
  const storage = yield* ServerStorage;
  const link = yield* AgentLink;
  Store.setMeta(storage, { revoked: "1" });
  link.close(CloseCode.revoked, "revoked");
});

export const onAlarm = Effect.fn("ServerCore.onAlarm")(function* () {
  const memory = yield* ServerMemory;
  memory.alarmAt = null;
  yield* pump();
});

// ---------------------------------------------------------------------------
// RPC
// ---------------------------------------------------------------------------

export const enqueue = Effect.fn("ServerCore.enqueue")(function* (input: unknown) {
  const storage = yield* ServerStorage;
  const sealer = yield* Sealer;
  const ids = yield* CommandIds;
  const now = (yield* ServerClock).now();
  const request = yield* Schema.decodeUnknownEffect(EnqueueRequestSchema)(input).pipe(
    Effect.mapError((e) => new InvalidCommand({ message: e.message })),
  );
  const id = ids.next();
  const payload = yield* sealer.seal(encodeCommand(request.command), payloadAad(id));
  Store.insertCommand(storage, {
    id,
    tag: request.command._tag,
    groupId: request.groupId,
    revisionId: request.revisionId,
    payload,
    timeoutSec: request.timeoutSec,
    createdAt: now,
  });
  yield* pump();
  return { commandId: id };
});

export const cancel = Effect.fn("ServerCore.cancel")(function* (commandId: string) {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  const state = Store.commandState(storage, commandId);
  if (state === "queued") {
    finishAndReport(storage, memory, commandId, failure("cancelled", "cancelled"), now);
  } else if (state === "sent" || state === "running") {
    // The agent answers with a `cancelled` result. Without an agent nothing will answer.
    if (!link.state()?.ready || !link.send(cancelFrame(commandId))) {
      finishAndReport(storage, memory, commandId, failure("cancelled", "cancelled"), now);
    }
  } else {
    return;
  }
  yield* pump();
});

const parseJson = <T>(value: string | undefined): T | undefined =>
  value === undefined ? undefined : (JSON.parse(value) as T);

export const status = Effect.fn("ServerCore.status")(function* () {
  const storage = yield* ServerStorage;
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  const meta = Store.allMeta(storage);
  const state = link.state();
  const seen = [
    state?.lastSeenAt,
    link.lastPingAt() ?? undefined,
    parseJson<number>(meta.lastSeenAt),
  ].filter((t): t is number => t !== undefined);
  const lastSeenAt = seen.length > 0 ? Math.max(...seen) : undefined;
  const metrics = state?.metrics ?? parseJson<Metrics>(meta.metrics);
  const result: ServerStatus = {
    serverId: meta.serverId ?? "",
    teamId: meta.teamId ?? "",
    name: meta.name ?? "",
    online:
      state !== null && lastSeenAt !== undefined && now - lastSeenAt <= 3 * HEARTBEAT_SEC * 1000,
    groups: parseJson<ReadonlyArray<GroupState>>(meta.groups) ?? [],
    queueLength: Store.queueLength(storage),
    ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
    ...(meta.hostname !== undefined ? { hostname: meta.hostname } : {}),
    ...(meta.agentVersion !== undefined ? { agentVersion: meta.agentVersion } : {}),
    ...(meta.policyHash !== undefined ? { policyHash: meta.policyHash } : {}),
    ...(metrics !== undefined ? { metrics } : {}),
  };
  return result;
});

export const command = Effect.fn("ServerCore.command")(function* (commandId: string) {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  return Store.getRecord(storage, commandId, memory.phases) as CommandRecord | null;
});

export const listCommands = Effect.fn("ServerCore.listCommands")(function* (limit: number) {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const n = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), Store.KEEP_FINISHED) : 50;
  return Store.listRecords(storage, n, memory.phases);
});

export const allocatePorts = Effect.fn("ServerCore.allocatePorts")(function* (
  groupId: string,
  requests: ReadonlyArray<PortRequest>,
) {
  const storage = yield* ServerStorage;
  return (yield* Ports.allocatePorts(storage, groupId, requests)) as ReadonlyArray<PortAssignment>;
});

export const releasePorts = Effect.fn("ServerCore.releasePorts")(function* (groupId: string) {
  const storage = yield* ServerStorage;
  Ports.releasePorts(storage, groupId);
});
