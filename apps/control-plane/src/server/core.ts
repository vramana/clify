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
  type Heartbeat,
  type Hello,
  type Result as ResultFrame,
} from "@clify/protocol";
import type { PortAssignment, PortRequest, ServerStatus } from "../contracts.ts";
import { groupsSignature, HEARTBEAT_SEC, shouldPersist } from "./heartbeat.ts";
import { makeJournal, type Outcome } from "./journal.ts";
import { makeMeta } from "./meta.ts";
import { makeOutbox } from "./outbox.ts";
import * as Ports from "./ports.ts";
import {
  AgentLink,
  AlarmClock,
  CommandIds,
  type LinkState,
  Sealer,
  ServerClock,
  ServerMemory,
  ServerStorage,
  Team,
} from "./services.ts";

/** Consecutive undecodable frames after which the socket is closed. */
export const MAX_GARBAGE = 20;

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

const invalid = (message: string): Outcome => ({ ok: false, error: { code: "invalid", message } });

/** The storage modules of this server, over its SQLite and per-instance memory. */
const open = Effect.gen(function* () {
  const storage = yield* ServerStorage;
  const memory = yield* ServerMemory;
  const clock = yield* ServerClock;
  const outbox = makeOutbox(storage, memory);
  return {
    meta: makeMeta(storage),
    outbox,
    journal: makeJournal(storage, { outbox, phases: memory.phases, now: clock.now }),
  };
});

// ---------------------------------------------------------------------------
// Pump: expire, dispatch, alarm, report
// ---------------------------------------------------------------------------

const expire = Effect.fnUntraced(function* () {
  const { journal } = yield* open;
  const link = yield* AgentLink;
  for (const id of journal.expire()) link.send(cancelFrame(id));
});

const dispatch = Effect.fnUntraced(function* () {
  const { journal } = yield* open;
  const link = yield* AgentLink;
  const sealer = yield* Sealer;
  if (!link.state()?.ready) return;

  for (const c of journal.claim()) {
    if (c.payload === null) {
      journal.finish(c.id, invalid("command payload missing"));
      continue;
    }
    const opened = yield* Effect.result(sealer.open(c.payload, payloadAad(c.id)));
    const command = Result.isSuccess(opened) ? decodeCommand(opened.success) : null;
    if (command === null || Result.isFailure(command)) {
      yield* Effect.logError("cannot read stored command", c.id);
      journal.finish(c.id, invalid("stored command unreadable"));
      continue;
    }
    journal.handOver(c.id, () =>
      link.send(
        encodeServerFrame({
          v: PROTOCOL_VERSION,
          type: "command",
          id: c.id,
          deadlineMs: c.deadlineMs,
          command: command.success,
        }),
      ),
    );
  }
});

const reschedule = Effect.fnUntraced(function* () {
  const { journal } = yield* open;
  const memory = yield* ServerMemory;
  const alarm = yield* AlarmClock;
  const at = journal.nextAlarm();
  if (memory.alarmAt === undefined) memory.alarmAt = yield* alarm.get();
  if (at !== memory.alarmAt) {
    yield* alarm.set(at);
    memory.alarmAt = at;
  }
});

/** Delivers queued reports to the TeamDO in order. Stops at the first failure; retried on the next pump or frame. */
export const flush = Effect.fnUntraced(function* () {
  const { meta, outbox } = yield* open;
  const team = yield* Team;
  yield* outbox.drain(() => {
    const { teamId, serverId } = meta.read();
    if (!teamId || !serverId) return undefined;
    return (item) => team.deliver(teamId, serverId, item);
  });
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
  const { meta, outbox, journal } = yield* open;
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  meta.update({
    hostname: frame.hostname,
    agentVersion: frame.agentVersion,
    policyHash: frame.policyHash,
    os: frame.os,
    kernel: frame.kernel,
    podmanVersion: frame.podmanVersion,
    lastSeenAt: now,
  });
  link.send(
    encodeServerFrame({
      v: PROTOCOL_VERSION,
      type: "welcome",
      serverId: meta.read().serverId ?? "",
      heartbeatSec: HEARTBEAT_SEC,
    }),
  );
  for (const id of journal.reconcile(frame.running)) link.send(cancelFrame(id));
  outbox.push({
    kind: "online",
    info: {
      hostname: frame.hostname,
      agentVersion: frame.agentVersion,
      policyHash: frame.policyHash,
    },
  });
  const state = link.state();
  if (state) link.setState({ ...state, ready: true });
  yield* pump();
});

const onHeartbeat = Effect.fnUntraced(function* (frame: Heartbeat) {
  const { meta } = yield* open;
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  const state = link.state();
  if (!state) return;
  const sig = groupsSignature(frame.groups);
  const persist = shouldPersist(state, sig, now);
  if (persist) meta.update({ lastSeenAt: now, metrics: frame.metrics, groups: frame.groups });
  link.setState({
    ...state,
    metrics: frame.metrics,
    ...(persist ? { savedAt: now, savedSig: sig } : {}),
  });
  yield* flush();
});

const onResult = Effect.fnUntraced(function* (frame: ResultFrame) {
  const { journal } = yield* open;
  const outcome: Outcome = frame.ok
    ? { ok: true, tail: frame.tail, data: frame.data }
    : {
        ok: false,
        error: frame.error ?? { code: "failed", message: "command failed" },
        tail: frame.tail,
        data: frame.data,
      };
  if (!journal.finish(frame.id, outcome)) {
    yield* Effect.logDebug("result for a command that is not active", frame.id);
  }
  yield* pump();
});

const onEvent = Effect.fnUntraced(function* (event: AgentEvent) {
  const { outbox } = yield* open;
  outbox.push({ kind: "event", event });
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
      return (yield* open).journal.progress(frame.id, frame.phase);
    case "result":
      return yield* onResult(frame);
    case "event":
      return yield* onEvent(frame);
  }
});

/** Called with the attachment of a socket that closed; keeps its last-seen time across hibernation. */
export const onClose = Effect.fn("ServerCore.onClose")(function* (closed: LinkState | null) {
  const { meta } = yield* open;
  if (
    !closed?.lastSeenAt ||
    (closed.savedAt !== undefined && closed.lastSeenAt <= closed.savedAt) ||
    // destroy() closes the socket after wiping storage; don't recreate state.
    meta.read().serverId === undefined
  ) {
    return;
  }
  meta.update({ lastSeenAt: closed.lastSeenAt, metrics: closed.metrics });
});

// ---------------------------------------------------------------------------
// Connection admission and lifecycle
// ---------------------------------------------------------------------------

export const init = Effect.fn("ServerCore.init")(function* (input: {
  teamId: string;
  serverId: string;
  name: string;
}) {
  const { meta } = yield* open;
  meta.update({
    teamId: input.teamId,
    serverId: input.serverId,
    name: input.name,
    revoked: false,
  });
});

/** A new agent token was issued by enrollment: accept connections again. */
export const markEnrolled = Effect.fn("ServerCore.markEnrolled")(function* () {
  const { meta } = yield* open;
  meta.update({ revoked: false });
});

export type Admission = "ok" | "revoked" | "mismatch";

export const admit = Effect.fn("ServerCore.admit")(function* (ids: {
  serverId: string;
  teamId: string;
}) {
  const { meta } = yield* open;
  const current = meta.read();
  if (
    (current.serverId && current.serverId !== ids.serverId) ||
    (current.teamId && current.teamId !== ids.teamId)
  ) {
    return "mismatch" as Admission;
  }
  if (current.revoked) return "revoked" as Admission;
  if (!current.serverId || !current.teamId) {
    meta.update({ serverId: ids.serverId, teamId: ids.teamId });
  }
  return "ok" as Admission;
});

export const revoke = Effect.fn("ServerCore.revoke")(function* () {
  const { meta } = yield* open;
  const link = yield* AgentLink;
  meta.update({ revoked: true });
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
  const { journal } = yield* open;
  const sealer = yield* Sealer;
  const ids = yield* CommandIds;
  const request = yield* Schema.decodeUnknownEffect(EnqueueRequestSchema)(input).pipe(
    Effect.mapError((e) => new InvalidCommand({ message: e.message })),
  );
  const id = ids.next();
  const payload = yield* sealer.seal(encodeCommand(request.command), payloadAad(id));
  journal.enqueue({
    id,
    tag: request.command._tag,
    groupId: request.groupId,
    revisionId: request.revisionId,
    payload,
    timeoutSec: request.timeoutSec,
  });
  yield* pump();
  return { commandId: id };
});

export const cancel = Effect.fn("ServerCore.cancel")(function* (commandId: string) {
  const { journal } = yield* open;
  const link = yield* AgentLink;
  // Without an agent nothing would answer, so the command is cancelled here.
  const active = journal.cancel(
    commandId,
    () => link.state()?.ready === true && link.send(cancelFrame(commandId)),
  );
  if (active) yield* pump();
});

export const status = Effect.fn("ServerCore.status")(function* () {
  const { meta, journal } = yield* open;
  const link = yield* AgentLink;
  const now = (yield* ServerClock).now();
  const saved = meta.read();
  const state = link.state();
  const seen = [state?.lastSeenAt, link.lastPingAt() ?? undefined, saved.lastSeenAt].filter(
    (t): t is number => t !== undefined,
  );
  const lastSeenAt = seen.length > 0 ? Math.max(...seen) : undefined;
  const metrics = state?.metrics ?? saved.metrics;
  const result: ServerStatus = {
    serverId: saved.serverId ?? "",
    teamId: saved.teamId ?? "",
    name: saved.name ?? "",
    online:
      state !== null && lastSeenAt !== undefined && now - lastSeenAt <= 3 * HEARTBEAT_SEC * 1000,
    groups: saved.groups ?? [],
    queueLength: journal.queueLength(),
    ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
    ...(saved.hostname !== undefined ? { hostname: saved.hostname } : {}),
    ...(saved.agentVersion !== undefined ? { agentVersion: saved.agentVersion } : {}),
    ...(saved.policyHash !== undefined ? { policyHash: saved.policyHash } : {}),
    ...(metrics !== undefined ? { metrics } : {}),
  };
  return result;
});

export const command = Effect.fn("ServerCore.command")(function* (commandId: string) {
  const { journal } = yield* open;
  return journal.get(commandId);
});

export const listCommands = Effect.fn("ServerCore.listCommands")(function* (limit: number) {
  const { journal } = yield* open;
  return journal.list(limit);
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
