/** Servers: creation with a Cloudflare tunnel, enrollment, removal, status and agent events. */
import type { AgentEvent } from "@clify/protocol";
import { Effect } from "effect";
import type { ServerId, ServerStatus, ServerSummary } from "../contracts.ts";
import { TIMEOUTS } from "./apply.ts";
import {
  alert,
  cloudflareCall,
  cloudflareCredentials,
  requireCloudflare,
  type TeamEffect,
} from "./common.ts";
import { Directory, Runtime, Servers, TeamContext, rpc, teamError } from "./services.ts";

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const COMMAND_LOG_LINES = 2000;
const COMMAND_LOG_POLLS = 20;
const COMMAND_LOG_POLL_MS = 500;

export const installCommand = (releasesUrl: string, publicUrl: string, token: string) =>
  `curl -fsSL ${releasesUrl}/install.sh | sudo sh -s -- --url ${publicUrl} --token ${token}`;

const enroll = (serverId: ServerId) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const directory = yield* Directory;
    const teamId = store.get("team_id") ?? "";
    const enrollment = yield* rpc("create enrollment", () =>
      directory.createEnrollment(teamId, serverId),
    );
    return {
      installCommand: installCommand(runtime.releasesUrl, runtime.publicUrl, enrollment.token),
      expiresAt: enrollment.expiresAt,
    };
  });

export const addServer = (name: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const servers = yield* Servers;
    const trimmed = name.trim();
    if (!SERVER_NAME.test(trimmed)) {
      return yield* teamError("server name must be 1-63 letters, digits, '.', '_' or '-'");
    }
    if (store.serverByName(trimmed)) return yield* teamError(`a server named ${trimmed} exists`);
    const creds = yield* requireCloudflare;
    const teamId = store.get("team_id") ?? "";
    const serverId = runtime.randomId("srv");
    const tunnel = yield* cloudflareCall((cf) => cf.createTunnel(creds, `clify-${serverId}`));
    const created = yield* Effect.result(
      Effect.gen(function* () {
        yield* rpc("init server", () =>
          servers.get(serverId).init({ teamId, serverId, name: trimmed }),
        );
        store.insertServer(serverId, trimmed, tunnel.id, runtime.now());
        return yield* enroll(serverId);
      }),
    );
    if (created._tag === "Failure") {
      store.deleteServer(serverId);
      yield* cloudflareCall((cf) => cf.deleteTunnel(creds, tunnel.id)).pipe(Effect.ignore);
      yield* rpc("destroy server", () => servers.get(serverId).destroy()).pipe(Effect.ignore);
      return yield* created.failure;
    }
    return { serverId, ...created.success };
  });

export const reenrollServer = (serverId: ServerId) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    if (!store.server(serverId)) return yield* teamError("unknown server");
    return yield* enroll(serverId);
  });

export const removeServer = (serverId: ServerId): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const servers = yield* Servers;
    const directory = yield* Directory;
    const server = store.server(serverId);
    if (!server) return yield* teamError("unknown server");
    const running = store.applied().filter((r) => r.serverId === serverId);
    if (running.length > 0) {
      return yield* teamError(
        `server ${server.name} still runs ${running.map((r) => `${r.resource.key} (${r.environment})`).join(", ")}; move or remove them first`,
      );
    }
    if (store.links().some((l) => l.defaultServerId === serverId)) {
      return yield* teamError(`server ${server.name} is the default server of a repository link`);
    }
    yield* rpc("revoke agent", () => directory.revokeAgent(serverId));
    if (server.tunnelId) {
      const tunnelId = server.tunnelId;
      const creds = yield* cloudflareCredentials;
      if (creds) yield* cloudflareCall((cf) => cf.deleteTunnel(creds, tunnelId));
    }
    yield* rpc("destroy server", () => servers.get(serverId).destroy());
    store.deleteServer(serverId);
  });

const statusOf = (serverId: ServerId) =>
  Effect.flatMap(Servers, (servers) =>
    rpc("server status", () => servers.get(serverId).status()).pipe(
      Effect.orElseSucceed((): ServerStatus | null => null),
    ),
  );

export const serverStatuses = Effect.gen(function* () {
  const { store } = yield* TeamContext;
  const out: Array<{ id: string; name: string; status: ServerStatus | null }> = [];
  for (const server of store.servers()) {
    out.push({ id: server.id, name: server.name, status: yield* statusOf(server.id) });
  }
  return out;
});

export const toSummary = (s: {
  id: string;
  name: string;
  status: ServerStatus | null;
}): ServerSummary => ({
  id: s.id,
  name: s.name,
  online: s.status?.online ?? false,
  ...(s.status?.lastSeenAt === undefined ? {} : { lastSeenAt: s.status.lastSeenAt }),
  ...(s.status?.hostname === undefined ? {} : { hostname: s.status.hostname }),
  ...(s.status?.agentVersion === undefined ? {} : { agentVersion: s.status.agentVersion }),
  ...(s.status?.metrics === undefined ? {} : { metrics: s.status.metrics }),
});

export const listServers = Effect.map(serverStatuses, (all) => all.map(toSummary));

/** The agent (re)connected: hand it the tunnel token so cloudflared runs. */
export const onServerOnline = (serverId: ServerId): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const servers = yield* Servers;
    const server = store.server(serverId);
    if (!server?.tunnelId) return;
    const tunnelId = server.tunnelId;
    const creds = yield* cloudflareCredentials;
    if (!creds) {
      return yield* alert(`Server ${server.name} is online, but Cloudflare is not configured`);
    }
    const token = yield* cloudflareCall((cf) => cf.tunnelToken(creds, tunnelId));
    yield* rpc("enqueue tunnel", () =>
      servers.get(serverId).enqueue({
        command: { _tag: "tunnel", token },
        timeoutSec: TIMEOUTS.tunnel,
      }),
    );
  });

export const onAgentEvent = (serverId: ServerId, event: AgentEvent): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const name = store.server(serverId)?.name ?? serverId;
    const what = {
      oom_kill: "out of memory kill",
      unit_failed: "unit failed",
      disk_low: "disk space low",
      policy_violation: "policy violation",
    }[event.kind];
    const detail = event.detail.length > 300 ? `${event.detail.slice(0, 300)}…` : event.detail;
    yield* alert(
      `Server ${name}: ${what}${event.groupId ? ` in ${event.groupId}` : ""}: ${detail}`,
    );
  });

export const commandLog = (serverId: ServerId, commandId: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const servers = yield* Servers;
    if (!store.server(serverId)) return yield* teamError("unknown server");
    const server = servers.get(serverId);
    const { commandId: logCommand } = yield* rpc("enqueue commandLog", () =>
      server.enqueue({
        command: { _tag: "commandLog", commandId, tail: COMMAND_LOG_LINES },
        timeoutSec: 30,
      }),
    );
    for (let i = 0; i < COMMAND_LOG_POLLS; i++) {
      const record = yield* rpc("command", () => server.command(logCommand));
      if (record?.state === "succeeded") {
        return record.data?._tag === "logs" ? record.data.lines : record.tail;
      }
      if (record && (record.state === "failed" || record.state === "cancelled")) {
        return yield* teamError(record.error?.message ?? `could not read the log of ${commandId}`);
      }
      yield* Effect.promise(() => runtime.sleep(COMMAND_LOG_POLL_MS));
    }
    return yield* teamError("the server did not return the log in time; is it online?");
  });
