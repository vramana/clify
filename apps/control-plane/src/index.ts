import type { Env } from "./env.ts";
import { handleRequest } from "./http.ts";

export { DirectoryDO } from "./directory/do.ts";
export { ServerDO } from "./server/do.ts";
export { TeamDO } from "./team/do.ts";

export default {
  fetch: (request, env, ctx) => handleRequest(request, env, ctx),
} satisfies ExportedHandler<Env>;
