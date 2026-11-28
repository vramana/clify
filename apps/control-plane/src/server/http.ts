import { Effect } from "effect";
import type { DirectoryRpc, ServerId } from "../contracts.ts";
import { directoryStub, serverStub, type Env } from "../env.ts";
import { AgentGateway, agentRequest, json } from "./agent-http.ts";

/** Stubs are typed from placeholder classes, so view them through the contracts. */
const directory = (env: Env) => directoryStub(env) as unknown as DirectoryRpc;
const server = (env: Env, serverId: ServerId) =>
  serverStub(env, serverId) as unknown as {
    fetch(request: Request): Promise<Response>;
    markEnrolled(): Promise<void>;
  };

export const gatewayFor = (env: Env): AgentGateway["Service"] => ({
  redeemEnrollment: (token, hostname) => directory(env).redeemEnrollment(token, hostname),
  authenticateAgent: (token) => directory(env).authenticateAgent(token),
  markEnrolled: (serverId) => server(env, serverId).markEnrolled(),
  forwardConnect: (serverId, request) => server(env, serverId).fetch(request),
});

/**
 * Agent endpoints, mounted by src/http.ts under /agent/:
 *   POST /agent/enroll   EnrollRequest -> EnrollResponse (packages/protocol)
 *   GET  /agent/connect  WebSocket upgrade, `Authorization: Bearer <agent token>`
 */
export const handleAgentRequest = async (request: Request, env: Env): Promise<Response> =>
  Effect.runPromise(
    agentRequest(request).pipe(
      Effect.provideService(AgentGateway, gatewayFor(env)),
      Effect.catchCause((cause) =>
        Effect.logError("agent request failed", cause).pipe(
          Effect.as(json(500, { error: "internal error" })),
        ),
      ),
    ),
  );
