import { route } from "./api/router.ts";
import type { TeamClient } from "./api/deps.ts";
import type { Env } from "./env.ts";
import { directoryStub, teamStub } from "./env.ts";
import { handleAgentRequest } from "./server/http.ts";
import { handleUi } from "./ui/index.ts";

/** Worker entry routing. The routes themselves live in src/api/router.ts. */
export const handleRequest = async (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> =>
  route(request, {
    publicUrl: env.PUBLIC_URL,
    directory: directoryStub(env),
    // TeamDO's RPC methods land with the Team module; the stub is typed by contract until then.
    team: (teamId) => teamStub(env, teamId) as unknown as TeamClient,
    ui: (req, context) => handleUi(req, env, context),
    agent: (req) => handleAgentRequest(req, env),
    waitUntil: (promise) => ctx.waitUntil(promise),
  });
