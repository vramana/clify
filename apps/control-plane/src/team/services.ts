/**
 * External seams of the TeamDO, as Effect services. `do.ts` provides the live layers;
 * tests provide fakes.
 */
import * as Config from "@clify/config";
import * as Templates from "@clify/templates";
import { Context, Effect, Layer, Schema } from "effect";
import type { DirectoryRpc, ServerId, ServerRpc } from "../contracts.ts";
import type { SecretBox } from "../lib/crypto.ts";
import type { FetchFn } from "../lib/github.ts";
import type { TeamDb } from "./db/index.ts";

export class TeamError extends Schema.TaggedError<TeamError>()("TeamError", {
  message: Schema.String,
}) {}

export const teamError = (message: string) => new TeamError({ message });

export type DirectoryApi = Pick<
  DirectoryRpc,
  | "githubApp"
  | "teamForInstallation"
  | "createEnrollment"
  | "revokeAgent"
  | "claimDomains"
  | "releaseDomains"
>;

export class Directory extends Context.Service<Directory, DirectoryApi>()("clify/team/Directory") {}

export type ServerApi = Pick<
  ServerRpc,
  | "init"
  | "enqueue"
  | "cancel"
  | "status"
  | "command"
  | "allocatePorts"
  | "releasePorts"
  | "revoke"
  | "destroy"
>;

export class Servers extends Context.Service<Servers, { get(serverId: ServerId): ServerApi }>()(
  "clify/team/Servers",
) {}

/** The @clify/config functions the TeamDO uses. */
export interface ConfigApi {
  readonly parseConfig: typeof Config.parseConfig;
  readonly resolveEnvironment: typeof Config.resolveEnvironment;
  readonly planEnvironment: typeof Config.planEnvironment;
  readonly fingerprint: typeof Config.fingerprint;
  readonly resolveVariables: typeof Config.resolveVariables;
  readonly lowerApplication: typeof Config.lowerApplication;
  readonly lowerDatabase: typeof Config.lowerDatabase;
}

export class ConfigLib extends Context.Service<ConfigLib, ConfigApi>()("clify/team/ConfigLib") {
  static readonly live = Layer.succeed(ConfigLib, {
    parseConfig: Config.parseConfig,
    resolveEnvironment: Config.resolveEnvironment,
    planEnvironment: Config.planEnvironment,
    fingerprint: Config.fingerprint,
    resolveVariables: Config.resolveVariables,
    lowerApplication: Config.lowerApplication,
    lowerDatabase: Config.lowerDatabase,
  });
}

export interface TemplatesApi {
  readonly parseCatalog: typeof Templates.parseCatalog;
  readonly analyzeCompose: typeof Templates.analyzeCompose;
  readonly compileService: typeof Templates.compileService;
}

export class TemplatesLib extends Context.Service<TemplatesLib, TemplatesApi>()(
  "clify/team/TemplatesLib",
) {
  static readonly live = Layer.succeed(TemplatesLib, {
    parseCatalog: Templates.parseCatalog,
    analyzeCompose: Templates.analyzeCompose,
    compileService: Templates.compileService,
  });
}

/** Clock, randomness, timers and deployment settings. */
export interface RuntimeApi {
  readonly now: () => number;
  readonly randomId: (prefix: string) => string;
  /** Random secret value of the given kind and length. */
  readonly random: (
    kind: "password" | "base64" | "uuid" | "hex" | "user",
    length: number,
  ) => string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly publicUrl: string;
  readonly releasesUrl: string;
  readonly fetch: FetchFn;
}

export class Runtime extends Context.Service<Runtime, RuntimeApi>()("clify/team/Runtime") {}

export interface TeamContextApi {
  readonly db: TeamDb;
  readonly box: SecretBox;
  /** Sets the single DO alarm, or clears it with null. */
  readonly setAlarm: (at: number | null) => Promise<void>;
}

export class TeamContext extends Context.Service<TeamContext, TeamContextApi>()(
  "clify/team/TeamContext",
) {}

/** Wraps a Workers RPC call; the rejection's message becomes the TeamError message. */
export const rpc = <A>(what: string, f: () => Promise<A>): Effect.Effect<A, TeamError> =>
  Effect.tryPromise({
    try: f,
    catch: (e) => teamError(`${what}: ${e instanceof Error ? e.message : String(e)}`),
  });

const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const USER_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

const pick = (alphabet: string, length: number): string => {
  const out: string[] = [];
  // Rejection sampling keeps the distribution uniform.
  const limit = 256 - (256 % alphabet.length);
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out.push(alphabet[b % alphabet.length] as string);
    }
  }
  return out.join("");
};

export const randomValue: RuntimeApi["random"] = (kind, length) => {
  switch (kind) {
    case "uuid":
      return crypto.randomUUID();
    case "hex":
      return [...crypto.getRandomValues(new Uint8Array(Math.ceil(length / 2)))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .slice(0, length);
    case "base64": {
      const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil((length * 3) / 4)));
      return btoa(String.fromCharCode(...bytes)).slice(0, length);
    }
    case "user":
      return pick(USER_ALPHABET, length);
    case "password":
      return pick(PASSWORD_ALPHABET, length);
  }
};
