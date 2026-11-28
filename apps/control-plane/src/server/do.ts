import { DurableObject } from "cloudflare:workers";
import { Context, Effect } from "effect";
import type {
  EnqueueRequest,
  PortRequest,
  ServerId,
  ServerRpc,
  TeamId,
  TeamRpc,
} from "../contracts.ts";
import { teamStub, type Env } from "../env.ts";
import { randomId, secretBox, type SecretBox } from "../lib/crypto.ts";
import { migrate, type Storage } from "../lib/sql.ts";
import * as Core from "./core.ts";
import { SERVER_ID_HEADER, TEAM_ID_HEADER } from "./agent-http.ts";
import {
  AgentLink,
  AlarmClock,
  CommandIds,
  type LinkState,
  makeMemory,
  type Outgoing,
  SealError,
  Sealer,
  ServerClock,
  ServerMemory,
  type ServerServices,
  ServerStorage,
  Team,
  TeamUnavailable,
} from "./services.ts";
import { MIGRATIONS } from "./store.ts";

const deliver = (team: TeamRpc, serverId: ServerId, item: Outgoing): Promise<void> => {
  switch (item.kind) {
    case "finished":
      return team.onCommandFinished(serverId, item.report);
    case "event":
      return team.onAgentEvent(serverId, item.event);
    case "online":
      return team.onServerOnline(serverId, item.info);
  }
};

/**
 * One per server (name = serverId). Holds the agent WebSocket via the Hibernation API.
 * All logic lives in ./core.ts; this class only adapts Durable Object APIs to its services.
 *
 * Revocation: `revoke()` sets a flag that refuses connections. It is cleared by `init()` or
 * by `markEnrolled()`, which /agent/enroll calls after the Directory issued a new agent token.
 */
export class ServerDO extends DurableObject<Env> implements ServerRpc {
  private readonly context: Context.Context<ServerServices>;
  private box: Promise<SecretBox> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = ctx.storage as unknown as Storage;
    migrate(storage, MIGRATIONS);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

    const sealWith =
      (op: (box: SecretBox) => Promise<string>) => (): Effect.Effect<string, SealError> =>
        Effect.tryPromise({
          try: async () => op(await this.secrets()),
          catch: (e) => new SealError({ message: String(e) }),
        });

    this.context = Context.make(ServerStorage, storage).pipe(
      Context.add(ServerClock, { now: () => Date.now() }),
      Context.add(CommandIds, { next: () => randomId("cmd") }),
      Context.add(AgentLink, {
        state: () => {
          const ws = this.socket();
          return ws ? (ws.deserializeAttachment() as LinkState) : null;
        },
        setState: (state) => this.socket()?.serializeAttachment(state),
        send: (frame) => {
          const ws = this.socket();
          if (!ws) return false;
          try {
            ws.send(frame);
            return true;
          } catch {
            return false;
          }
        },
        close: (code, reason) => {
          for (const ws of ctx.getWebSockets()) ws.close(code, reason);
        },
        lastPingAt: () => {
          const ws = this.socket();
          return ws ? (ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null) : null;
        },
      }),
      Context.add(Team, {
        deliver: (teamId: TeamId, serverId: ServerId, item: Outgoing) =>
          Effect.tryPromise({
            try: () => deliver(teamStub(env, teamId) as unknown as TeamRpc, serverId, item),
            catch: (e) => new TeamUnavailable({ message: String(e) }),
          }),
      }),
      Context.add(Sealer, {
        seal: (plain, aad) => sealWith((box) => box.encrypt(plain, aad))(),
        open: (sealed, aad) => sealWith((box) => box.decrypt(sealed, aad))(),
      }),
      Context.add(AlarmClock, {
        get: () => Effect.promise(() => ctx.storage.getAlarm()),
        set: (at) =>
          Effect.promise(() =>
            at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at),
          ),
      }),
      Context.add(ServerMemory, makeMemory()),
    );
  }

  private secrets(): Promise<SecretBox> {
    this.box ??= secretBox(this.env.MASTER_KEY);
    return this.box;
  }

  /** Newest open agent socket. Older ones are closed when a new one is accepted. */
  private socket(): WebSocket | undefined {
    let newest: WebSocket | undefined;
    let newestAt = -1;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const at = (ws.deserializeAttachment() as LinkState | null)?.connectedAt ?? 0;
      if (at > newestAt) {
        newest = ws;
        newestAt = at;
      }
    }
    return newest;
  }

  private run<A, E>(effect: Effect.Effect<A, E, ServerServices>): Promise<A> {
    return Effect.runPromise(Effect.provideContext(effect, this.context));
  }

  override async fetch(request: Request): Promise<Response> {
    const serverId = request.headers.get(SERVER_ID_HEADER);
    const teamId = request.headers.get(TEAM_ID_HEADER);
    if (!serverId || !teamId || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("bad request", { status: 400 });
    }
    const admission = await this.run(Core.admit({ serverId, teamId }));
    if (admission !== "ok") return new Response(admission, { status: 403 });

    for (const ws of this.ctx.getWebSockets()) ws.close(Core.CloseCode.replaced, "replaced");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const state: LinkState = { connectedAt: Date.now(), ready: false, garbage: 0 };
    pair[1].serializeAttachment(state);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const current = this.socket()?.deserializeAttachment() as LinkState | undefined;
    const own = ws.deserializeAttachment() as LinkState | null;
    // Frames still arriving on a replaced socket are dropped.
    if (!current || !own || own.connectedAt !== current.connectedAt) return;
    await this.run(Core.onMessage(message));
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.run(Core.onClose(ws.deserializeAttachment() as LinkState | null));
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.run(Core.onClose(ws.deserializeAttachment() as LinkState | null));
  }

  override async alarm(): Promise<void> {
    await this.run(Core.onAlarm());
  }

  // ServerRpc ------------------------------------------------------------------

  init(input: { teamId: TeamId; serverId: ServerId; name: string }) {
    return this.run(Core.init(input));
  }

  /** Not in ServerRpc: called by /agent/enroll once a new agent token exists. */
  markEnrolled() {
    return this.run(Core.markEnrolled());
  }

  enqueue(request: EnqueueRequest) {
    return this.run(Core.enqueue(request));
  }

  cancel(commandId: string) {
    return this.run(Core.cancel(commandId));
  }

  status() {
    return this.run(Core.status());
  }

  command(commandId: string) {
    return this.run(Core.command(commandId));
  }

  listCommands(limit: number) {
    return this.run(Core.listCommands(limit));
  }

  allocatePorts(groupId: string, requests: ReadonlyArray<PortRequest>) {
    return this.run(Core.allocatePorts(groupId, requests));
  }

  releasePorts(groupId: string) {
    return this.run(Core.releasePorts(groupId));
  }

  revoke() {
    return this.run(Core.revoke());
  }

  async destroy(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(Core.CloseCode.removed, "removed");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    Object.assign(this.context.pipe(Context.get(ServerMemory)), makeMemory());
    migrate(this.ctx.storage as unknown as Storage, MIGRATIONS);
  }
}
