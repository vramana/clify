/** Assembles the TeamDO services into one layer and runs programs with it. */
import { Effect, Layer } from "effect";
import { Cloudflare, type CloudflareApi } from "../lib/cloudflare.ts";
import { Github, type GithubApi } from "../lib/github.ts";
import type { TeamEffect } from "./common.ts";
import {
  type ConfigApi,
  ConfigLib,
  Directory,
  type DirectoryApi,
  Runtime,
  type RuntimeApi,
  type ServerApi,
  Servers,
  TeamContext,
  type TeamContextApi,
  type TemplatesApi,
  TemplatesLib,
} from "./services.ts";

export interface TeamDeps {
  readonly context: TeamContextApi;
  readonly runtime: RuntimeApi;
  readonly directory: DirectoryApi;
  readonly server: (serverId: string) => ServerApi;
  readonly github: GithubApi;
  readonly cloudflare: CloudflareApi;
  /** Defaults to @clify/config. */
  readonly config?: ConfigApi;
  /** Defaults to @clify/templates. */
  readonly templates?: TemplatesApi;
}

export const teamLayer = (deps: TeamDeps) =>
  Layer.mergeAll(
    Layer.succeed(TeamContext, deps.context),
    Layer.succeed(Runtime, deps.runtime),
    Layer.succeed(Directory, deps.directory),
    Layer.succeed(Servers, { get: deps.server }),
    Layer.succeed(Github, deps.github),
    Layer.succeed(Cloudflare, deps.cloudflare),
    deps.config ? Layer.succeed(ConfigLib, deps.config) : ConfigLib.live,
    deps.templates ? Layer.succeed(TemplatesLib, deps.templates) : TemplatesLib.live,
  );

export const runner = (deps: TeamDeps) => {
  const layer = teamLayer(deps);
  return <A>(effect: TeamEffect<A>): Promise<A> =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)));
};
