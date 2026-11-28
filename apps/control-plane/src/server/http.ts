import type { Env } from "../env.ts";

/**
 * Agent endpoints, mounted by src/http.ts under /agent/:
 *   POST /agent/enroll   EnrollRequest -> EnrollResponse (packages/protocol)
 *   GET  /agent/connect  WebSocket upgrade, `Authorization: Bearer <agent token>`
 * Owned by the Server module.
 */
export const handleAgentRequest = async (_request: Request, _env: Env): Promise<Response> =>
  new Response("Not found", { status: 404 });
