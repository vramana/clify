import type { DirectoryDO } from "./directory/do.ts";
import type { ServerDO } from "./server/do.ts";
import type { TeamDO } from "./team/do.ts";

export interface Env {
  readonly DIRECTORY: DurableObjectNamespace<DirectoryDO>;
  readonly TEAM: DurableObjectNamespace<TeamDO>;
  readonly SERVER: DurableObjectNamespace<ServerDO>;
  /** Public origin, e.g. https://clify.example.com. No trailing slash. */
  readonly PUBLIC_URL: string;
  /** Base64 of 32 random bytes. Encrypts every secret stored in Durable Object SQLite. */
  readonly MASTER_KEY: string;
  /** Required to register the first owner. Unset it after setup. */
  readonly SETUP_TOKEN?: string;
  /** Where install.sh and agent binaries are downloaded from, e.g. https://github.com/vramana/clify/releases/latest/download */
  readonly RELEASES_URL: string;
}

export const directoryStub = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
export const teamStub = (env: Env, teamId: string) => env.TEAM.get(env.TEAM.idFromName(teamId));
export const serverStub = (env: Env, serverId: string) =>
  env.SERVER.get(env.SERVER.idFromName(serverId));
