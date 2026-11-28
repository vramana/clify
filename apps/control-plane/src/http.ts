import type { Env } from "./env.ts";

/** Worker entry routing. Owned by the Worker/Directory module. */
export const handleRequest = async (
  _request: Request,
  _env: Env,
  _ctx: ExecutionContext,
): Promise<Response> => new Response("Not found", { status: 404 });
