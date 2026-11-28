/**
 * coolify.json, strict subset (see docs/decisions.md and docs/upstream/coolify-json.md).
 *
 * Pure: no I/O, no clock, no randomness except through the `generate` callback.
 * This file fixes the public API. Implementation modules live next to it.
 */
import type { Group, Name } from "@clify/protocol";
import { Effect, Schema } from "effect";

// ---------------------------------------------------------------------------
// Parsed model
// ---------------------------------------------------------------------------

export type EnvVarSpec = (
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "required" }
  | {
      readonly kind: "generate";
      readonly generate: "password" | "base64" | "uuid";
      readonly length: number;
      /** Increase to generate a new value. */
      readonly rotation: number;
    }
  | {
      readonly kind: "ref";
      /** `team.X`, `environment.X`, or `resource.<key>.internal_url|host|port`. */
      readonly ref: string;
    }
) & {
  readonly buildtime: boolean;
  readonly runtime: boolean;
  /** For services: Compose services that get this variable. Empty = all. */
  readonly containers: ReadonlyArray<string>;
};

export interface HealthCheckSpec {
  readonly path?: string;
  readonly command?: ReadonlyArray<string>;
  readonly port?: number;
  readonly intervalSec: number;
  readonly timeoutSec: number;
  readonly retries: number;
  readonly startPeriodSec: number;
}

export interface StorageSpec {
  /** Volume name suffix, unique within the resource. */
  readonly name: string;
  readonly mountPath: string;
}

export interface FileSpec {
  readonly mountPath: string;
  readonly content: string;
}

export interface Limits {
  readonly memoryMb: number;
  readonly cpus?: number;
}

export interface ApplicationResource {
  readonly type: "application";
  readonly key: string;
  readonly name?: string;
  /** Server name. Default: the link's server. */
  readonly server?: string;
  readonly source: {
    readonly githubApp?: string;
    /** "owner/name". Default: the linked repository. */
    readonly repository?: string;
    /** Default: the environment's branch. */
    readonly branch?: string;
  };
  readonly build: {
    readonly pack: "dockerfile";
    readonly dockerfile: string;
    readonly context: string;
  };
  /** Full URLs, e.g. "https://api.acme.com". */
  readonly domains: ReadonlyArray<string>;
  readonly exposes: ReadonlyArray<number>;
  readonly env: Readonly<Record<string, EnvVarSpec>>;
  readonly healthCheck?: HealthCheckSpec;
  readonly limits: Limits;
  readonly storages: ReadonlyArray<StorageSpec>;
  readonly files: ReadonlyArray<FileSpec>;
  readonly restart: "always" | "on-failure" | "no";
}

export interface ServiceResource {
  readonly type: "service";
  readonly key: string;
  readonly name?: string;
  readonly server?: string;
  /** Coolify template slug. Exactly one of `template` and `compose`. */
  readonly template?: string;
  readonly compose?: string;
  /** Per Compose service overrides. */
  readonly services: Readonly<Record<string, { readonly domains: ReadonlyArray<string> }>>;
  readonly env: Readonly<Record<string, EnvVarSpec>>;
  /** From the `x-memory` extension key. */
  readonly memory: {
    readonly defaultMb: number;
    readonly perService: Readonly<Record<string, number>>;
  };
}

export interface BackupSpec {
  /** Cron expression (5 fields, UTC) or "hourly" | "daily" | "weekly". */
  readonly frequency: string;
  /** Name of a team S3 storage. */
  readonly s3Storage: string;
  /** Number of backups to keep in S3. 0 = keep all. Pruning is left to bucket lifecycle rules. */
  readonly retention: number;
}

export interface DatabaseResource {
  readonly type: "postgresql" | "redis";
  readonly key: string;
  readonly name?: string;
  readonly server?: string;
  /** Default: docker.io/library/postgres:17-alpine or docker.io/library/redis:7-alpine. */
  readonly image?: string;
  /** Postgres database and user. Password is always generated and stored. */
  readonly credentials: { readonly user: string; readonly database: string };
  readonly backups: ReadonlyArray<BackupSpec>;
  readonly env: Readonly<Record<string, EnvVarSpec>>;
  readonly limits: Limits;
  readonly storages: ReadonlyArray<StorageSpec>;
  readonly config?: string;
  readonly initScripts: ReadonlyArray<{ readonly filename: string; readonly content: string }>;
}

export type Resource = ApplicationResource | ServiceResource | DatabaseResource;

export interface EnvironmentSpec {
  readonly branch: string;
  /** Raw overrides, merged by `resolveEnvironment`. */
  readonly overrides: Readonly<Record<string, unknown>>;
}

export interface ConfigFile {
  readonly version: 1;
  readonly project?: string;
  readonly resources: Readonly<Record<string, Resource>>;
  /** Empty when the file has no `environments`: one environment, "production", on the link's branch. */
  readonly environments: Readonly<Record<string, EnvironmentSpec>>;
  readonly moved: ReadonlyArray<{ readonly from: string; readonly to: string }>;
}

export interface ResolvedEnvironment {
  readonly name: string;
  readonly branch: string;
  readonly resources: Readonly<Record<string, Resource>>;
  readonly moved: ReadonlyArray<{ readonly from: string; readonly to: string }>;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ConfigIssue extends Schema.Class<ConfigIssue>("@clify/config/ConfigIssue")({
  /** JSON path, e.g. "resources.api.basic_auth". */
  path: Schema.String,
  message: Schema.String,
}) {}

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  issues: Schema.Array(ConfigIssue),
}) {}

export class NotImplemented extends Schema.TaggedError<NotImplemented>()("NotImplemented", {
  what: Schema.String,
}) {}

// ---------------------------------------------------------------------------
// Parse and resolve
// ---------------------------------------------------------------------------

/** Parses and validates the raw file text. Every unsupported key is reported, not ignored. */
export const parseConfig = (text: string): Effect.Effect<ConfigFile, ConfigError> =>
  Effect.fail(
    new ConfigError({
      issues: [new ConfigIssue({ path: "", message: `not implemented (${text.length} bytes)` })],
    }),
  );

/**
 * The environment a push to `branch` updates, with per-environment overrides merged
 * (objects merge by key, lists replace, null removes). `defaultBranch` is the branch
 * of the single implicit environment when the file declares none.
 */
export const resolveEnvironment = (
  _file: ConfigFile,
  _branch: string,
  _defaultBranch: string,
): Effect.Effect<ResolvedEnvironment | null, ConfigError> =>
  Effect.fail(
    new ConfigError({ issues: [new ConfigIssue({ path: "", message: "not implemented" })] }),
  );

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** What is stored per applied resource, to diff the next push against. */
export interface AppliedResource {
  readonly key: string;
  readonly type: Resource["type"];
  /** Stable hash of the resource spec. */
  readonly fingerprint: string;
  readonly spec: Resource;
}

export interface Change {
  readonly resourceKey: string;
  readonly action: "create" | "update" | "replace" | "remove" | "rename";
  /** remove, replace, a removed env var or storage, a changed database image major. */
  readonly destructive: boolean;
  /** Field paths that change. Never values. */
  readonly fields: ReadonlyArray<string>;
}

export interface Plan {
  readonly changes: ReadonlyArray<Change>;
  readonly destructive: boolean;
}

export const fingerprint = (_resource: Resource): string => "";

export const planEnvironment = (
  _applied: ReadonlyArray<AppliedResource>,
  _next: ResolvedEnvironment,
): Plan => ({ changes: [], destructive: false });

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

export interface VariableContext {
  /** `team.X` and `environment.X` values. */
  readonly shared: (scope: "team" | "environment", key: string) => string | undefined;
  /** Values set in the UI for `required` variables, and previously generated values. */
  readonly stored: (key: string) => string | undefined;
  /** `resource.<key>.internal_url|host|port` of other resources in the environment. */
  readonly resourceRef: (
    resourceKey: string,
    field: "internal_url" | "host" | "port",
  ) => string | undefined;
  /** Random value for a `generate` variable. */
  readonly generate: (kind: "password" | "base64" | "uuid", length: number) => string;
}

export interface ResolvedVariables {
  /** `value` variables. */
  readonly env: Readonly<Record<string, string>>;
  /** `required`, `generate` and `ref` variables. */
  readonly secretEnv: Readonly<Record<string, string>>;
  /** Build arguments (variables with `buildtime: true`). */
  readonly buildArgs: Readonly<Record<string, string>>;
  /** Newly generated values the caller must persist (key -> value). */
  readonly generated: Readonly<Record<string, string>>;
  /** `required` variables without a value, and refs that point nowhere. Deploy is held. */
  readonly missing: ReadonlyArray<string>;
}

export const resolveVariables = (
  _env: Readonly<Record<string, EnvVarSpec>>,
  _context: VariableContext,
): ResolvedVariables => ({ env: {}, secretEnv: {}, buildArgs: {}, generated: {}, missing: [] });

// ---------------------------------------------------------------------------
// Lowering to agent deploy specs
// ---------------------------------------------------------------------------

export interface LowerContext {
  readonly groupId: Name;
  readonly envNetwork: Name;
  readonly revision: string;
  readonly variables: ResolvedVariables;
  /** Host port for each exposed container port (from ServerDO.allocatePorts). */
  readonly hostPort: (containerPort: number) => number;
}

/** `image` is the local tag produced by the build command. */
export const lowerApplication = (
  _resource: ApplicationResource,
  _context: LowerContext & { readonly image: string },
): Effect.Effect<Group, ConfigError> => Effect.fail(new ConfigError({ issues: [] }));

export interface DatabaseConnection {
  /** DNS name on the environment network (the resource key). */
  readonly host: string;
  readonly port: number;
  /** e.g. postgres://user:password@db:5432/app or redis://:password@cache:6379 */
  readonly internalUrl: string;
}

export const lowerDatabase = (
  _resource: DatabaseResource,
  _context: LowerContext & { readonly password: string },
): Effect.Effect<{ readonly group: Group; readonly connection: DatabaseConnection }, ConfigError> =>
  Effect.fail(new ConfigError({ issues: [] }));
