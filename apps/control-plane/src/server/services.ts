/** Seams of the server core. The DO provides real implementations; tests provide fakes. */
import { Context, type Effect, Schema } from "effect";
import type { AgentEvent, Metrics } from "@clify/protocol";
import type { CommandReport, ServerId, TeamId } from "../contracts.ts";
import type { Storage } from "../lib/sql.ts";

export class ServerStorage extends Context.Service<ServerStorage, Storage>()(
  "clify/server/ServerStorage",
) {}

export class ServerClock extends Context.Service<ServerClock, { readonly now: () => number }>()(
  "clify/server/ServerClock",
) {}

export class CommandIds extends Context.Service<CommandIds, { readonly next: () => string }>()(
  "clify/server/CommandIds",
) {}

/**
 * State of the current connection, kept on the WebSocket attachment so it survives
 * hibernation without a SQLite write per frame.
 */
export interface LinkState {
  readonly connectedAt: number;
  /** True once the agent sent `hello` on this connection. Commands are only sent after it. */
  readonly ready: boolean;
  readonly lastSeenAt?: number;
  readonly metrics?: Metrics;
  /** When heartbeat values were last written to SQLite, and the groups signature written. */
  readonly savedAt?: number;
  readonly savedSig?: string;
  /** Consecutive frames that failed to decode. */
  readonly garbage: number;
}

export interface AgentLinkShape {
  /** State of the newest open socket, or null when no agent is connected. */
  readonly state: () => LinkState | null;
  readonly setState: (state: LinkState) => void;
  /** Sends a text frame on the newest open socket. False when there is none or sending threw. */
  readonly send: (frame: string) => boolean;
  readonly close: (code: number, reason: string) => void;
  /** Time of the last auto-answered "ping", which does not wake the object. */
  readonly lastPingAt: () => number | null;
}

export class AgentLink extends Context.Service<AgentLink, AgentLinkShape>()(
  "clify/server/AgentLink",
) {}

export type Outgoing =
  | { readonly kind: "finished"; readonly report: CommandReport }
  | { readonly kind: "event"; readonly event: AgentEvent }
  | {
      readonly kind: "online";
      readonly info: { hostname: string; agentVersion: string; policyHash: string };
    };

export class TeamUnavailable extends Schema.TaggedError<TeamUnavailable>()("TeamUnavailable", {
  message: Schema.String,
}) {}

export class Team extends Context.Service<
  Team,
  {
    readonly deliver: (
      teamId: TeamId,
      serverId: ServerId,
      item: Outgoing,
    ) => Effect.Effect<void, TeamUnavailable>;
  }
>()("clify/server/Team") {}

export class SealError extends Schema.TaggedError<SealError>()("SealError", {
  message: Schema.String,
}) {}

/** Encrypts command payloads at rest (they carry tokens and S3 keys). */
export class Sealer extends Context.Service<
  Sealer,
  {
    readonly seal: (plaintext: string, aad: string) => Effect.Effect<string, SealError>;
    readonly open: (ciphertext: string, aad: string) => Effect.Effect<string, SealError>;
  }
>()("clify/server/Sealer") {}

export class AlarmClock extends Context.Service<
  AlarmClock,
  {
    readonly get: () => Effect.Effect<number | null>;
    readonly set: (at: number | null) => Effect.Effect<void>;
  }
>()("clify/server/AlarmClock") {}

/** Per-instance memory. Lost on hibernation, so only holds what may be lost. */
export interface Memory {
  /** Latest progress phase of in-flight commands. */
  readonly phases: Map<string, string>;
  /** undefined: unknown since wake-up. */
  outboxPending: boolean | undefined;
  flushing: boolean;
  /** Alarm currently set in storage. undefined: unknown since wake-up. */
  alarmAt: number | null | undefined;
}

export const makeMemory = (): Memory => ({
  phases: new Map(),
  outboxPending: undefined,
  flushing: false,
  alarmAt: undefined,
});

export class ServerMemory extends Context.Service<ServerMemory, Memory>()(
  "clify/server/ServerMemory",
) {}

export type ServerServices =
  ServerStorage | ServerClock | CommandIds | AgentLink | Team | Sealer | AlarmClock | ServerMemory;
