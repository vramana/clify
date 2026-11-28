import { Group } from "@clify/protocol";
import { Effect, Result, Schema } from "effect";
import { ConfigError, ConfigIssue } from "./errors.ts";
import { DATA_PATHS, DEFAULT_IMAGES } from "./resources.ts";
import type {
  ApplicationResource,
  DatabaseConnection,
  DatabaseResource,
  FileSpec,
  HealthCheckSpec,
  LowerContext,
} from "./types.ts";

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DEFAULT_FILE_MODE = 0o644;

const PG_CONFIG_PATH = "/etc/postgresql/postgresql.conf";
const REDIS_CONFIG_PATH = "/usr/local/etc/redis/redis.conf";
const INITDB_DIR = "/docker-entrypoint-initdb.d";

const DB_HEALTH = { intervalSec: 5, timeoutSec: 5, retries: 10, startPeriodSec: 10 };

/** UTF-8 -> base64 without Buffer, which workerd lacks. */
export const toBase64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

const fileMount = (file: FileSpec) => ({
  target: file.mountPath,
  contentBase64: file.isDirectory === true ? "" : toBase64(file.content),
  isDirectory: file.isDirectory === true,
  mode: file.mode ?? DEFAULT_FILE_MODE,
});

const fail = (path: string, message: string) =>
  Effect.fail(new ConfigError({ issues: [new ConfigIssue({ path, message })] }));

const volumeName = (groupId: string, storage: string): string => `${groupId}-${storage}`;

const checkVolumes = (path: string, names: ReadonlyArray<string>) => {
  const bad = names.find((n) => !NAME.test(n));
  return bad === undefined
    ? undefined
    : fail(path, `volume name "${bad}" is longer than 63 characters; use a shorter storage name`);
};

/** Validates the produced spec against the wire schema, so a bad spec never reaches an agent. */
const decodeGroup = (resourceKey: string, group: unknown): Effect.Effect<Group, ConfigError> => {
  const result = Schema.decodeUnknownResult(Group)(group);
  return Result.isFailure(result)
    ? fail(`resources.${resourceKey}`, `invalid deploy spec: ${result.failure.message}`)
    : Effect.succeed(result.success);
};

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Tries wget first (busybox images), then curl. */
const httpHealthTest = (port: number, path: string): ReadonlyArray<string> => {
  const url = quote(`http://127.0.0.1:${port}${path}`);
  return ["CMD-SHELL", `wget -q --spider ${url} || curl -fsS -o /dev/null ${url}`];
};

const healthcheck = (spec: HealthCheckSpec, test: ReadonlyArray<string>) => ({
  test,
  intervalSec: spec.intervalSec,
  timeoutSec: spec.timeoutSec,
  retries: spec.retries,
  startPeriodSec: spec.startPeriodSec,
});

/** `image` is the local tag produced by the build command. */
export const lowerApplication = (
  resource: ApplicationResource,
  context: LowerContext & { readonly image: string },
): Effect.Effect<Group, ConfigError> =>
  Effect.suspend(() => {
    const path = `resources.${resource.key}`;
    const volumes = resource.storages.map((s) => volumeName(context.groupId, s.name));
    const bad = checkVolumes(`${path}.storages`, volumes);
    if (bad !== undefined) return bad;

    let test: ReadonlyArray<string> | undefined;
    const hc = resource.healthCheck;
    if (hc?.command !== undefined) test = hc.command;
    else if (hc !== undefined) {
      const port = hc.port ?? resource.exposes[0];
      if (port === undefined) {
        return fail(`${path}.health_check.port`, "an HTTP health check needs a port");
      }
      test = httpHealthTest(port, hc.path ?? "/");
    }

    return decodeGroup(resource.key, {
      id: context.groupId,
      kind: "app",
      revision: context.revision,
      envNetwork: context.envNetwork,
      containers: [
        {
          name: "app",
          image: context.image,
          env: { ...context.variables.env },
          secretEnv: { ...context.variables.secretEnv },
          files: resource.files.map(fileMount),
          mounts: resource.storages.map((s, i) => ({
            volume: volumes[i],
            target: s.mountPath,
            readOnly: false,
          })),
          ports: resource.exposes.map((containerPort) => ({
            containerPort,
            hostPort: context.hostPort(containerPort),
          })),
          aliases: [resource.key],
          ...(hc !== undefined && test !== undefined ? { healthcheck: healthcheck(hc, test) } : {}),
          dependsOn: [],
          memoryMaxMb: resource.limits.memoryMb,
          ...(resource.limits.cpus !== undefined ? { cpus: resource.limits.cpus } : {}),
          oomPriority: "app",
          capAdd: [],
          readOnlyRootfs: false,
          restart: resource.restart,
          excludeFromHealth: false,
        },
      ],
      volumes: volumes.map((name) => ({ name })),
    });
  });

export const lowerDatabase = (
  resource: DatabaseResource,
  context: LowerContext & { readonly password: string },
): Effect.Effect<{ readonly group: Group; readonly connection: DatabaseConnection }, ConfigError> =>
  Effect.suspend(() => {
    const path = `resources.${resource.key}`;
    const pg = resource.type === "postgresql";
    const dataVolume = volumeName(context.groupId, "data");
    const extra = resource.storages.map((s) => volumeName(context.groupId, s.name));
    const bad = checkVolumes(`${path}.storages`, [dataVolume, ...extra]);
    if (bad !== undefined) return bad;

    const files: Array<FileSpec> = [];
    let command: ReadonlyArray<string> | undefined;
    const env: Record<string, string> = { ...context.variables.env };
    const secretEnv: Record<string, string> = { ...context.variables.secretEnv };
    let test: ReadonlyArray<string>;
    let connection: DatabaseConnection;
    const host = resource.key;
    const password = encodeURIComponent(context.password);

    if (pg) {
      const { user, database } = resource.credentials;
      env["POSTGRES_USER"] = user;
      env["POSTGRES_DB"] = database;
      secretEnv["POSTGRES_PASSWORD"] = context.password;
      for (const script of resource.initScripts) {
        files.push({ mountPath: `${INITDB_DIR}/${script.filename}`, content: script.content });
      }
      if (resource.config !== undefined) {
        files.push({ mountPath: PG_CONFIG_PATH, content: resource.config });
        // A custom config file replaces the image's, which listens on all addresses.
        command = ["postgres", "-c", `config_file=${PG_CONFIG_PATH}`, "-c", "listen_addresses=*"];
      }
      test = ["CMD", "pg_isready", "-U", user, "-d", database];
      connection = {
        host,
        port: 5432,
        internalUrl: `postgres://${encodeURIComponent(user)}:${password}@${host}:5432/${encodeURIComponent(database)}`,
      };
    } else {
      secretEnv["REDIS_PASSWORD"] = context.password;
      let configArg = "";
      if (resource.config !== undefined) {
        files.push({ mountPath: REDIS_CONFIG_PATH, content: resource.config });
        configArg = ` ${REDIS_CONFIG_PATH}`;
      }
      command = [
        "sh",
        "-c",
        `exec redis-server${configArg} --requirepass "$REDIS_PASSWORD" --appendonly yes`,
      ];
      // REDISCLI_AUTH avoids the password on the command line; an unauthenticated
      // ping would get NOAUTH yet still exit 0.
      test = ["CMD-SHELL", 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli ping | grep -q PONG'];
      connection = { host, port: 6379, internalUrl: `redis://:${password}@${host}:6379` };
    }

    const enabled = resource.healthCheckEnabled !== false;
    const timings = resource.healthCheck ?? DB_HEALTH;
    return decodeGroup(resource.key, {
      id: context.groupId,
      kind: "database",
      revision: context.revision,
      envNetwork: context.envNetwork,
      containers: [
        {
          name: "db",
          image: resource.image ?? DEFAULT_IMAGES[resource.type],
          ...(command !== undefined ? { command } : {}),
          env,
          secretEnv,
          files: files.map(fileMount),
          mounts: [
            { volume: dataVolume, target: DATA_PATHS[resource.type], readOnly: false },
            ...resource.storages.map((s, i) => ({
              volume: extra[i],
              target: s.mountPath,
              readOnly: false,
            })),
          ],
          ports: [],
          aliases: [resource.key],
          ...(enabled ? { healthcheck: healthcheck(timings, test) } : {}),
          dependsOn: [],
          memoryMaxMb: resource.limits.memoryMb,
          ...(resource.limits.cpus !== undefined ? { cpus: resource.limits.cpus } : {}),
          oomPriority: "database",
          capAdd: [],
          readOnlyRootfs: false,
          restart: "always",
          excludeFromHealth: false,
        },
      ],
      volumes: [dataVolume, ...extra].map((name) => ({ name })),
    }).pipe(Effect.map((group) => ({ group, connection })));
  });
