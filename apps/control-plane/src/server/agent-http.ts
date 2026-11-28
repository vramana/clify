/** Agent HTTP endpoints, independent of the Worker bindings so tests can provide a fake gateway. */
import { Context, Effect, Schema } from "effect";
import { EnrollRequest, EnrollResponse } from "@clify/protocol";
import type { DirectoryRpc, ServerId, TeamId } from "../contracts.ts";

/** Set only by this handler on requests it forwards to a ServerDO. */
export const SERVER_ID_HEADER = "x-clify-server-id";
export const TEAM_ID_HEADER = "x-clify-team-id";

const MAX_ENROLL_BODY = 4096;

/** What the agent endpoints need from the Directory and the ServerDOs. */
export class AgentGateway extends Context.Service<
  AgentGateway,
  {
    readonly redeemEnrollment: DirectoryRpc["redeemEnrollment"];
    readonly authenticateAgent: DirectoryRpc["authenticateAgent"];
    /** Clears a ServerDO's revoked flag after a new agent token was issued. */
    readonly markEnrolled: (serverId: ServerId) => Promise<void>;
    readonly forwardConnect: (serverId: ServerId, request: Request) => Promise<Response>;
  }
>()("clify/server/AgentGateway") {}

const EnrollJson = Schema.fromJsonString(
  Schema.Struct({
    enrollmentToken: EnrollRequest.fields.enrollmentToken.check(Schema.isMinLength(1)),
    hostname: EnrollRequest.fields.hostname.check(Schema.isMinLength(1), Schema.isMaxLength(253)),
  }),
);
const encodeEnrollResponse = Schema.encodeSync(EnrollResponse);

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const enroll = Effect.fn("agent.enroll")(function* (request: Request) {
  const gateway = yield* AgentGateway;
  if (request.method !== "POST") return json(405, { error: "method not allowed" });
  const text = yield* Effect.promise(() => request.text());
  if (text.length > MAX_ENROLL_BODY) return json(413, { error: "body too large" });
  const body = Schema.decodeUnknownResult(EnrollJson)(text);
  if (body._tag === "Failure") return json(400, { error: "invalid enroll request" });
  const redeemed = yield* Effect.promise(() =>
    gateway.redeemEnrollment(body.success.enrollmentToken, body.success.hostname),
  );
  if (!redeemed) return json(401, { error: "invalid or expired enrollment token" });
  // The token is spent either way, so a failure here must not fail the enrollment.
  yield* Effect.tryPromise(() => gateway.markEnrolled(redeemed.serverId)).pipe(
    Effect.catch((e) => Effect.logError("markEnrolled failed", redeemed.serverId, String(e))),
  );
  return json(
    200,
    encodeEnrollResponse({ serverId: redeemed.serverId, agentToken: redeemed.agentToken }),
  );
});

const bearer = (request: Request): string | null => {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
};

/** Copy of the request that carries only our trusted identity headers, never the client's. */
export const forwardedRequest = (
  request: Request,
  ids: { serverId: ServerId; teamId: TeamId },
): Request => {
  const headers = new Headers(request.headers);
  headers.delete(SERVER_ID_HEADER);
  headers.delete(TEAM_ID_HEADER);
  headers.delete("authorization");
  headers.set(SERVER_ID_HEADER, ids.serverId);
  headers.set(TEAM_ID_HEADER, ids.teamId);
  return new Request(request, { headers });
};

const connect = Effect.fn("agent.connect")(function* (request: Request) {
  const gateway = yield* AgentGateway;
  if (request.method !== "GET") return json(405, { error: "method not allowed" });
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return json(426, { error: "expected a WebSocket upgrade" });
  }
  const token = bearer(request);
  if (!token) return json(401, { error: "missing agent token" });
  const agent = yield* Effect.promise(() => gateway.authenticateAgent(token));
  if (!agent) return json(401, { error: "invalid agent token" });
  return yield* Effect.promise(() =>
    gateway.forwardConnect(agent.serverId, forwardedRequest(request, agent)),
  );
});

export const agentRequest = Effect.fn("agent.request")(function* (request: Request) {
  const { pathname } = new URL(request.url);
  if (pathname === "/agent/enroll") return yield* enroll(request);
  if (pathname === "/agent/connect") return yield* connect(request);
  return json(404, { error: "not found" });
});
