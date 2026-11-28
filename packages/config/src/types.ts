import type { Name } from "@clify/protocol";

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
  /** Full Compose-style test, e.g. ["CMD-SHELL", "pg_isready"]. */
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
  /** From `chmod`, e.g. "0600". Default 0644. */
  readonly mode?: number;
  /** From `is_directory`. `content` is empty. */
  readonly isDirectory?: boolean;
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
    /** Relative to the repository root, e.g. "Dockerfile" or "backend/Dockerfile". */
    readonly dockerfile: string;
    /** Relative to the repository root, "." for the root. */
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
  /**
   * Postgres database and user. Password is always generated and stored.
   * Redis has no `credentials` upstream: always `{ user: "default", database: "0" }`.
   */
  readonly credentials: { readonly user: string; readonly database: string };
  readonly backups: ReadonlyArray<BackupSpec>;
  readonly env: Readonly<Record<string, EnvVarSpec>>;
  /** Timings for the built-in check (pg_isready / redis-cli ping). Absent = defaults. */
  readonly healthCheck?: HealthCheckSpec;
  /** False when `health_check.enabled` is false. Absent = true. */
  readonly healthCheckEnabled?: boolean;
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
  /**
   * The `resources` object as written in the file. `resolveEnvironment` merges overrides
   * into it and validates the result. Always set by `parseConfig`; plain JSON, so it
   * survives storing the parsed file.
   */
  readonly rawResources?: Readonly<Record<string, unknown>>;
}

export interface ResolvedEnvironment {
  readonly name: string;
  readonly branch: string;
  readonly resources: Readonly<Record<string, Resource>>;
  readonly moved: ReadonlyArray<{ readonly from: string; readonly to: string }>;
}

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
  /** For `rename`: the old key. `resourceKey` is the new one. */
  readonly from?: string;
}

export interface Plan {
  readonly changes: ReadonlyArray<Change>;
  readonly destructive: boolean;
}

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

// ---------------------------------------------------------------------------
// Lowering
// ---------------------------------------------------------------------------

export interface LowerContext {
  readonly groupId: Name;
  readonly envNetwork: Name;
  readonly revision: string;
  readonly variables: ResolvedVariables;
  /** Host port for each exposed container port (from ServerDO.allocatePorts). */
  readonly hostPort: (containerPort: number) => number;
}

export interface DatabaseConnection {
  /** DNS name on the environment network (the resource key). */
  readonly host: string;
  readonly port: number;
  /** e.g. postgres://user:password@db:5432/app or redis://:password@cache:6379 */
  readonly internalUrl: string;
}
