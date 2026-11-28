import { describe, expect, test } from "bun:test";
import { Group, type Name } from "@clify/protocol";
import { Result, Schema } from "effect";
import {
  type ApplicationResource,
  type DatabaseResource,
  type LowerContext,
  lowerApplication,
  lowerDatabase,
  type ResolvedVariables,
  toBase64,
} from "../src/index.ts";
import { app, file, fixture, parseOk, pg, redis, run } from "./helpers.ts";

const full = parseOk(fixture("full.json"));

const variables: ResolvedVariables = {
  env: { NODE_ENV: "production" },
  secretEnv: { SESSION_SECRET: "s3cret" },
  buildArgs: {},
  generated: {},
  missing: [],
};

const ctx = (groupId: string, extra: Partial<LowerContext> = {}): LowerContext => ({
  groupId: groupId as Name,
  envNetwork: "env-shop-production" as Name,
  revision: "rev_01",
  variables,
  hostPort: (port) => 20000 + port,
  ...extra,
});

/** Round-trips through the wire schema, as the ServerDO will. */
const expectValidGroup = (group: unknown) => {
  const decoded = Schema.decodeUnknownResult(Group)(group);
  if (Result.isFailure(decoded)) throw new Error(decoded.failure.message);
  expect(Schema.encodeSync(Group)(decoded.success)).toEqual(group as Group);
};

const ok = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw new Error(JSON.stringify(result.failure));
  return result.success;
};

describe("toBase64", () => {
  test("UTF-8", () => {
    expect(toBase64("héllo ✓")).toBe(Buffer.from("héllo ✓", "utf8").toString("base64"));
    const big = "x".repeat(100_000);
    expect(toBase64(big)).toBe(Buffer.from(big).toString("base64"));
  });
});

describe("lowerApplication", () => {
  const api = full.resources["api"] as ApplicationResource;

  test("full fixture", () => {
    const group = ok(
      run(
        lowerApplication(api, { ...ctx("api-production"), image: "localhost/clify/api:3f2c1a9" }),
      ),
    );
    expectValidGroup(group);
    expect(group as unknown).toEqual({
      id: "api-production",
      kind: "app",
      revision: "rev_01",
      envNetwork: "env-shop-production",
      containers: [
        {
          name: "app",
          image: "localhost/clify/api:3f2c1a9",
          env: { NODE_ENV: "production" },
          secretEnv: { SESSION_SECRET: "s3cret" },
          files: [
            {
              target: "/app/config.json",
              contentBase64: toBase64('{"debug":false}'),
              isDirectory: false,
              mode: 0o600,
            },
            { target: "/app/tmp", contentBase64: "", isDirectory: true, mode: 0o644 },
          ],
          mounts: [{ volume: "api-production-uploads", target: "/app/uploads", readOnly: false }],
          ports: [
            { containerPort: 3000, hostPort: 23000 },
            { containerPort: 9090, hostPort: 29090 },
          ],
          aliases: ["api"],
          healthcheck: {
            test: [
              "CMD-SHELL",
              "wget -q --spider 'http://127.0.0.1:3000/healthz' || curl -fsS -o /dev/null 'http://127.0.0.1:3000/healthz'",
            ],
            intervalSec: 10,
            timeoutSec: 3,
            retries: 5,
            startPeriodSec: 15,
          },
          dependsOn: [],
          memoryMaxMb: 512,
          cpus: 1.5,
          oomPriority: "app",
          capAdd: [],
          readOnlyRootfs: false,
          restart: "on-failure",
          excludeFromHealth: false,
        },
      ],
      volumes: [{ name: "api-production-uploads" }],
    });
  });

  test("minimal app: no healthcheck, no ports, health port defaults to the first exposed", () => {
    const minimal = parseOk(file({ web: app() })).resources["web"] as ApplicationResource;
    const group = ok(run(lowerApplication(minimal, { ...ctx("web-production"), image: "img" })));
    expectValidGroup(group);
    expect(group.containers[0].healthcheck).toBeUndefined();
    expect(group.containers[0].ports).toEqual([]);
    expect(group.containers[0].restart).toBe("always");
    expect(group.containers[0]).not.toHaveProperty("cpus");

    const checked = parseOk(
      file({ web: app({ ports: { exposes: "8080" }, health_check: { path: "/up" } }) }),
    ).resources["web"] as ApplicationResource;
    const g2 = ok(run(lowerApplication(checked, { ...ctx("web-production"), image: "img" })));
    expect(g2.containers[0].healthcheck?.test[1]).toContain("http://127.0.0.1:8080/up");
  });

  test("command health check", () => {
    const r = parseOk(file({ web: app({ health_check: { type: "cmd", command: "test -f /ok" } }) }))
      .resources["web"] as ApplicationResource;
    const group = ok(run(lowerApplication(r, { ...ctx("web-production"), image: "img" })));
    expect(group.containers[0].healthcheck?.test).toEqual(["CMD-SHELL", "test -f /ok"]);
  });

  test("a volume name that is too long fails with a path", () => {
    const r = parseOk(file({ web: app({ storages: { ["s".repeat(60)]: { mount: "/s" } } }) }))
      .resources["web"] as ApplicationResource;
    const result = run(lowerApplication(r, { ...ctx("web-production"), image: "img" }));
    if (Result.isSuccess(result)) throw new Error("expected failure");
    expect(result.failure.issues[0]?.path).toBe("resources.web.storages");
  });

  test("an invalid context is caught by the wire schema", () => {
    const r = parseOk(file({ web: app() })).resources["web"] as ApplicationResource;
    const result = run(lowerApplication(r, { ...ctx("Bad_Group"), image: "img" }));
    expect(Result.isFailure(result)).toBe(true);
  });
});

describe("lowerDatabase", () => {
  test("postgres from the full fixture", () => {
    const db = full.resources["db"] as DatabaseResource;
    const { group, connection } = ok(
      run(
        lowerDatabase(db, {
          ...ctx("db-production", {
            variables: { ...variables, env: { PGTZ: "UTC" }, secretEnv: {} },
          }),
          password: "p@ss/word",
        }),
      ),
    );
    expectValidGroup(group);
    expect(connection).toEqual({
      host: "db",
      port: 5432,
      internalUrl: "postgres://shop:p%40ss%2Fword@db:5432/shop",
    });
    expect(group.kind).toBe("database");
    const c = group.containers[0];
    expect(c).toMatchObject({
      name: "db",
      image: "docker.io/library/postgres:17-alpine",
      command: [
        "postgres",
        "-c",
        "config_file=/etc/postgresql/postgresql.conf",
        "-c",
        "listen_addresses=*",
      ],
      env: { PGTZ: "UTC", POSTGRES_USER: "shop", POSTGRES_DB: "shop" },
      secretEnv: { POSTGRES_PASSWORD: "p@ss/word" },
      mounts: [
        { volume: "db-production-data", target: "/var/lib/postgresql/data", readOnly: false },
      ],
      ports: [],
      aliases: ["db"],
      healthcheck: {
        test: ["CMD", "pg_isready", "-U", "shop", "-d", "shop"],
        intervalSec: 10,
        timeoutSec: 5,
        retries: 10,
        startPeriodSec: 10,
      },
      memoryMaxMb: 1024,
      oomPriority: "database",
      readOnlyRootfs: false,
      restart: "always",
    });
    expect(c.files.map((f) => f.target)).toEqual([
      "/docker-entrypoint-initdb.d/01-init.sql",
      "/etc/postgresql/postgresql.conf",
    ]);
    expect(c.files[0]?.contentBase64).toBe(toBase64("CREATE EXTENSION IF NOT EXISTS pgcrypto;"));
    expect(group.volumes as unknown).toEqual([{ name: "db-production-data" }]);
  });

  test("minimal postgres matches the protocol fixture shape", () => {
    const db = parseOk(
      file({ db: pg({ credentials: { user: "app", database: "app" }, limits: { memory: "1g" } }) }),
    ).resources["db"] as DatabaseResource;
    const { group } = ok(
      run(
        lowerDatabase(db, {
          ...ctx("db-production", { variables: { ...variables, env: {}, secretEnv: {} } }),
          password: "s3cret",
        }),
      ),
    );
    expectValidGroup(group);
    expect(group.containers[0]).not.toHaveProperty("command");
    expect(group.containers[0].files).toEqual([]);
    expect(group.containers[0].healthcheck?.startPeriodSec).toBe(10);
  });

  test("redis", () => {
    const cache = full.resources["cache"] as DatabaseResource;
    const { group, connection } = ok(
      run(
        lowerDatabase(cache, {
          ...ctx("cache-production", { variables: { ...variables, env: {}, secretEnv: {} } }),
          password: "a b",
        }),
      ),
    );
    expectValidGroup(group);
    expect(connection).toEqual({
      host: "cache",
      port: 6379,
      internalUrl: "redis://:a%20b@cache:6379",
    });
    expect(group.containers[0]).toMatchObject({
      name: "db",
      image: "docker.io/library/redis:7-alpine",
      command: ["sh", "-c", 'exec redis-server --requirepass "$REDIS_PASSWORD" --appendonly yes'],
      env: {},
      secretEnv: { REDIS_PASSWORD: "a b" },
      mounts: [{ volume: "cache-production-data", target: "/data", readOnly: false }],
      aliases: ["cache"],
      memoryMaxMb: 128,
      oomPriority: "database",
      ports: [],
    });
    expect(group.containers[0].healthcheck?.test.join(" ")).toContain("redis-cli ping");
  });

  test("redis with a config file and extra storage, health check disabled", () => {
    const cache = parseOk(
      file({
        c: redis({
          config: { file: "maxmemory 64mb\n" },
          storages: { logs: { mount: "/logs" } },
          health_check: { enabled: false },
        }),
      }),
    ).resources["c"] as DatabaseResource;
    const { group } = ok(run(lowerDatabase(cache, { ...ctx("c-dev"), password: "pw" })));
    expectValidGroup(group);
    const c = group.containers[0];
    expect(c.command?.[2]).toBe(
      'exec redis-server /usr/local/etc/redis/redis.conf --requirepass "$REDIS_PASSWORD" --appendonly yes',
    );
    expect(c.files[0]?.target).toBe("/usr/local/etc/redis/redis.conf");
    expect(c.healthcheck).toBeUndefined();
    expect(group.volumes as unknown).toEqual([{ name: "c-dev-data" }, { name: "c-dev-logs" }]);
  });
});
