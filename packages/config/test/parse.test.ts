import { describe, expect, test } from "bun:test";
import type { ApplicationResource, DatabaseResource, ServiceResource } from "../src/index.ts";
import { app, file, fixture, issuesOf, parseOk, pathsOf, pg, redis, service } from "./helpers.ts";

describe("upstream doc example", () => {
  const issues = issuesOf(fixture("upstream-example.json"));

  test("is rejected only for what clify requires beyond upstream", () => {
    expect(issues.map((i) => i.path).sort()).toEqual([
      "resources.api.limits.memory",
      "resources.db.backups[0].s3_storage",
      "resources.db.limits.memory",
    ]);
  });

  test("names the memory limit requirement", () => {
    const memory = issues.find((i) => i.path === "resources.api.limits.memory");
    expect(memory?.message).toContain("memory limit");
  });

  test("accepts its variables once the subset requirements are met", () => {
    const raw = JSON.parse(fixture("upstream-example.json"));
    raw.resources.api.limits = { memory: "512m" };
    raw.resources.db.limits = { memory: "1g" };
    raw.resources.db.backups[0].s3_storage = "s3";
    const parsed = parseOk(JSON.stringify(raw));
    const api = parsed.resources["api"] as ApplicationResource;
    expect(api.env["STRIPE_KEY"]).toEqual({
      kind: "required",
      buildtime: false,
      runtime: true,
      containers: [],
    });
    expect(api.env["SESSION_SECRET"]).toMatchObject({
      kind: "generate",
      generate: "password",
      length: 64,
      rotation: 0,
    });
    expect(api.source).toEqual({ repository: "acme/api", branch: "main" });
    expect(api.build).toEqual({ pack: "dockerfile", dockerfile: "Dockerfile", context: "." });
    expect(api.exposes).toEqual([3000]);
    expect(parsed.environments["staging"]?.branch).toBe("staging");
  });
});

describe("full valid file", () => {
  const parsed = parseOk(fixture("full.json"));

  test("top level", () => {
    expect(parsed.version).toBe(1);
    expect(parsed.project).toBe("shop");
    expect(Object.keys(parsed.resources).sort()).toEqual(["api", "cache", "db", "stats"]);
    expect(parsed.moved).toEqual([{ from: "web", to: "api" }]);
    expect(parsed.environments["production"]).toEqual({ branch: "main", overrides: {} });
  });

  test("application", () => {
    const api = parsed.resources["api"] as ApplicationResource;
    expect(api).toMatchObject({
      type: "application",
      key: "api",
      name: "API",
      server: "web-1",
      source: { githubApp: "acme-app", repository: "acme/shop", branch: "main" },
      build: { pack: "dockerfile", context: "api", dockerfile: "api/docker/Dockerfile.prod" },
      domains: ["https://api.acme.com", "https://www.api.acme.com"],
      exposes: [3000, 9090],
      limits: { memoryMb: 512, cpus: 1.5 },
      storages: [{ name: "uploads", mountPath: "/app/uploads" }],
      restart: "on-failure",
      healthCheck: {
        path: "/healthz",
        port: 3000,
        intervalSec: 10,
        timeoutSec: 3,
        retries: 5,
        startPeriodSec: 15,
      },
    });
    expect(api.files).toEqual([
      { mountPath: "/app/config.json", content: '{"debug":false}', mode: 0o600 },
      { mountPath: "/app/tmp", content: "", isDirectory: true },
    ]);
    expect(Object.keys(api.env)).not.toContain("x-note");
    expect(api.env["NODE_ENV"]).toEqual({
      kind: "value",
      value: "production",
      buildtime: true,
      runtime: true,
      containers: [],
    });
    expect(api.env["NPM_TOKEN"]).toMatchObject({ buildtime: true, runtime: false });
    expect(api.env["SESSION_SECRET"]).toMatchObject({ rotation: 1, length: 64 });
  });

  test("service", () => {
    const stats = parsed.resources["stats"] as ServiceResource;
    expect(stats).toEqual({
      type: "service",
      key: "stats",
      name: "Plausible",
      template: "plausible",
      services: { plausible: { domains: ["https://stats.acme.com"] } },
      env: {
        ADMIN_EMAIL: {
          kind: "value",
          value: "ops@acme.com",
          buildtime: false,
          runtime: true,
          containers: ["plausible"],
        },
      },
      memory: { defaultMb: 256, perService: { plausible_db: 1024 } },
    });
  });

  test("postgresql", () => {
    const db = parsed.resources["db"] as DatabaseResource;
    expect(db).toMatchObject({
      type: "postgresql",
      image: "docker.io/library/postgres:17-alpine",
      credentials: { user: "shop", database: "shop" },
      backups: [{ frequency: "0 3 * * *", s3Storage: "backups", retention: 14 }],
      limits: { memoryMb: 1024 },
      config: "max_connections = 50\n",
      initScripts: [
        { filename: "01-init.sql", content: "CREATE EXTENSION IF NOT EXISTS pgcrypto;" },
      ],
      healthCheck: { intervalSec: 10, timeoutSec: 5, retries: 10, startPeriodSec: 10 },
    });
  });

  test("redis", () => {
    const cache = parsed.resources["cache"] as DatabaseResource;
    expect(cache).toMatchObject({
      type: "redis",
      credentials: { user: "default", database: "0" },
      backups: [{ frequency: "hourly", s3Storage: "backups", retention: 0 }],
      limits: { memoryMb: 128 },
      initScripts: [],
    });
    expect(cache.image).toBeUndefined();
  });

  test("keeps the raw resources for environment merges", () => {
    expect(parsed.rawResources?.["api"]).toBeDefined();
    expect(JSON.parse(JSON.stringify(parsed)).rawResources).toEqual(parsed.rawResources);
  });
});

describe("top level", () => {
  test("invalid JSON", () => {
    expect(issuesOf("{")[0]?.message).toContain("invalid JSON");
  });

  test("not an object", () => {
    expect(pathsOf("[]")).toEqual([""]);
  });

  test("version must be 1", () => {
    expect(pathsOf(JSON.stringify({ version: 2, resources: {} }))).toEqual(["version"]);
    expect(pathsOf(JSON.stringify({ resources: {} }))).toEqual(["version"]);
  });

  test("resources is required", () => {
    expect(pathsOf(JSON.stringify({ version: 1 }))).toEqual(["resources"]);
  });

  test.each(["unmanage", "minimum_coolify_version", "import"])("rejects %s", (key) => {
    const issues = issuesOf(file({}, { [key]: key === "minimum_coolify_version" ? "4.0" : [] }));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe(key);
    expect(issues[0]?.message).toContain("not supported");
  });

  test("unknown top-level key", () => {
    expect(pathsOf(file({}, { servers: {} }))).toEqual(["servers"]);
  });

  test("x- keys are allowed anywhere", () => {
    const parsed = parseOk(
      file(
        { api: app({ "x-team": "a", build: { pack: "dockerfile", "x-cache": true } }) },
        { "x-anything": { nested: 1 } },
      ),
    );
    expect(parsed.resources["api"]).toBeDefined();
  });

  test("collects every issue, not just the first", () => {
    const issues = issuesOf(
      file({
        a: app({ basic_auth: { enabled: true }, image: { name: "nginx" } }),
        b: pg({ public: { enabled: true } }),
      }),
    );
    expect(issues.map((i) => i.path).sort()).toEqual([
      "resources.a.basic_auth",
      "resources.a.image",
      "resources.b.public.enabled",
    ]);
  });

  test("resource keys follow the upstream pattern", () => {
    expect(pathsOf(file({ Api: app() }))).toEqual(["resources.Api"]);
    expect(pathsOf(file({ "1api": app() }))).toEqual(['resources["1api"]']);
    expect(pathsOf(file({ api_v2: app() }))).toEqual(["resources.api_v2"]);
  });

  test("moved entries", () => {
    expect(parseOk(file({ api: app() }, { moved: [{ from: "web", to: "api" }] })).moved).toEqual([
      { from: "web", to: "api" },
    ]);
    expect(pathsOf(file({ api: app() }, { moved: [{ from: "Web", to: "api" }] }))).toEqual([
      "moved[0].from",
    ]);
    expect(pathsOf(file({ api: app() }, { moved: [{ from: "api", to: "api" }] }))).toContain(
      "moved[0]",
    );
    expect(
      pathsOf(file({ api: app(), web: app() }, { moved: [{ from: "web", to: "api" }] })),
    ).toEqual(["moved[0].from"]);
    expect(pathsOf(file({ api: app() }, { moved: [{ from: "web" }] }))).toEqual(["moved[0].to"]);
  });
});

describe("resource types", () => {
  test.each(["mysql", "mariadb", "mongodb", "keydb", "dragonfly", "clickhouse", "sqlite"])(
    "rejects %s naming the type",
    (type) => {
      const issues = issuesOf(file({ x1: { type } }));
      expect(issues).toEqual([
        { path: "resources.x1.type", message: expect.stringContaining(`"${type}"`) },
      ]);
    },
  );

  test("unknown and missing type", () => {
    expect(issuesOf(file({ a: { type: "lambda" } }))[0]?.message).toContain("unknown");
    expect(pathsOf(file({ a: {} }))).toEqual(["resources.a.type"]);
  });
});

describe("application rejections", () => {
  const rejected: Record<string, unknown> = {
    image: { name: "nginx", tag: "1" },
    compose: { domains: {} },
    docker_run_options: "--privileged",
    labels: "traefik.enable=true",
    network: { aliases: "x" },
    basic_auth: { enabled: true },
    ip_allowlist: "10.0.0.0/8",
    redirect: "www",
    preview: { url_template: "{{pr_id}}.x" },
    scheduled_tasks: { t: { command: "x", frequency: "daily" } },
    swarm: { replicas: 2 },
    additional_servers: [{ server: "b" }],
    maintenance: { enabled: true },
    tags: ["a"],
    secret_manager: { token: "t" },
    settings: { is_static: true },
    destination: "d",
    domain_port_overrides: {},
    noindex_domains: [],
    storage_backups: {},
    deployment: { pre_command: "x" },
    "x-memory": { default: "1g" },
    bogus: 1,
  };
  for (const [key, value] of Object.entries(rejected)) {
    test(key, () => {
      expect(pathsOf(file({ api: app({ [key]: value }) }))).toEqual([`resources.api.${key}`]);
    });
  }

  test("null for an unsupported key is the same as leaving it out", () => {
    parseOk(file({ api: app({ labels: null, redirect: null }) }));
  });

  test.each(["nixpacks", "static", "dockercompose", "dockerimage"])("build pack %s", (pack) => {
    const issues = issuesOf(file({ api: app({ build: { pack } }) }));
    expect(issues).toEqual([
      { path: "resources.api.build.pack", message: expect.stringContaining(pack) },
    ]);
  });

  test("build pack is required", () => {
    expect(pathsOf(file({ api: app({ build: {} }) }))).toEqual(["resources.api.build.pack"]);
    const { build: _b, ...noBuild } = app();
    expect(pathsOf(file({ api: noBuild }))).toEqual(["resources.api.build.pack"]);
  });

  test("other build keys", () => {
    expect(
      pathsOf(
        file({
          api: app({
            build: {
              pack: "dockerfile",
              dockerfile: "FROM node",
              build_command: "npm run build",
              watch_paths: ["src"],
              dockerfile_location: "/../Dockerfile",
            },
          }),
        }),
      ).sort(),
    ).toEqual([
      "resources.api.build.build_command",
      "resources.api.build.dockerfile",
      "resources.api.build.dockerfile_location",
      "resources.api.build.watch_paths",
    ]);
  });

  test("sources other than GitHub", () => {
    expect(
      pathsOf(
        file({
          api: app({
            source: { gitlab_app: "g", commit: "abc", repository: "https://gitlab.com/a/b" },
          }),
        }),
      ).sort(),
    ).toEqual([
      "resources.api.source.commit",
      "resources.api.source.gitlab_app",
      "resources.api.source.repository",
    ]);
  });

  test("repository forms", () => {
    for (const repository of [
      "acme/api",
      "https://github.com/acme/api",
      "git@github.com:acme/api.git",
    ]) {
      const parsed = parseOk(file({ api: app({ source: { repository } }) }));
      expect((parsed.resources["api"] as ApplicationResource).source.repository).toBe("acme/api");
    }
  });

  test("limits.memory is required and converted", () => {
    const { limits: _l, ...noLimits } = app();
    expect(pathsOf(file({ api: noLimits }))).toEqual(["resources.api.limits.memory"]);
    expect(pathsOf(file({ api: app({ limits: { cpus: "1" } }) }))).toEqual([
      "resources.api.limits.memory",
    ]);
    expect(pathsOf(file({ api: app({ limits: { memory: "lots" } }) }))).toEqual([
      "resources.api.limits.memory",
    ]);
    expect(pathsOf(file({ api: app({ limits: { memory: "0" } }) }))).toEqual([
      "resources.api.limits.memory",
    ]);
    const cases: Record<string, number> = {
      "512m": 512,
      "1g": 1024,
      "1.5G": 1536,
      "2048MiB": 2048,
      "524288k": 512,
    };
    for (const [memory, mb] of Object.entries(cases)) {
      const parsed = parseOk(file({ api: app({ limits: { memory } }) }));
      expect((parsed.resources["api"] as ApplicationResource).limits.memoryMb).toBe(mb);
    }
  });

  test("limits other than memory and cpus are only accepted at their defaults", () => {
    parseOk(file({ api: app({ limits: { memory: "1g", memory_swap: "0", cpu_shares: 1024 } }) }));
    expect(
      pathsOf(
        file({
          api: app({ limits: { memory: "1g", memory_swap: "2g", cpuset: "0,1", cpu_shares: 512 } }),
        }),
      ).sort(),
    ).toEqual([
      "resources.api.limits.cpu_shares",
      "resources.api.limits.cpuset",
      "resources.api.limits.memory_swap",
    ]);
  });

  test("ports", () => {
    expect(
      pathsOf(file({ api: app({ ports: { exposes: "3000", mappings: "80:3000" } }) })),
    ).toEqual(["resources.api.ports.mappings"]);
    expect(pathsOf(file({ api: app({ ports: { exposes: "70000" } }) }))).toEqual([
      "resources.api.ports.exposes",
    ]);
    expect(pathsOf(file({ api: app({ domains: ["https://a.example.com"] }) }))).toEqual([
      "resources.api.ports.exposes",
    ]);
  });

  test("domains", () => {
    expect(
      pathsOf(
        file({
          api: app({
            ports: { exposes: "80" },
            domains: [
              "api.acme.com",
              "ftp://a.com",
              "https://u:p@a.com",
              "https://ok.com",
              "https://ok.com",
            ],
          }),
        }),
      ),
    ).toEqual([
      "resources.api.domains[0]",
      "resources.api.domains[1]",
      "resources.api.domains[2]",
      "resources.api.domains[4]",
    ]);
  });

  test("two resources can't share a host", () => {
    expect(
      pathsOf(
        file({
          a: app({ ports: { exposes: "80" }, domains: ["https://x.com"] }),
          b: app({ ports: { exposes: "80" }, domains: ["https://x.com/b"] }),
        }),
      ),
    ).toEqual(["resources.b.domains[0]"]);
  });

  test("health check", () => {
    const cmd = parseOk(
      file({ api: app({ health_check: { type: "cmd", command: "test -f /tmp/ok" } }) }),
    ).resources["api"] as ApplicationResource;
    expect(cmd.healthCheck?.command).toEqual(["CMD-SHELL", "test -f /tmp/ok"]);
    const off = parseOk(file({ api: app({ health_check: { enabled: false, path: "/" } }) }))
      .resources["api"] as ApplicationResource;
    expect(off.healthCheck).toBeUndefined();
    expect(
      pathsOf(
        file({
          api: app({
            ports: { exposes: "80" },
            health_check: {
              method: "POST",
              scheme: "https",
              response_text: "ok",
              return_code: 204,
              path: "/a b",
              interval: 0,
            },
          }),
        }),
      ).sort(),
    ).toEqual([
      "resources.api.health_check.interval",
      "resources.api.health_check.method",
      "resources.api.health_check.path",
      "resources.api.health_check.response_text",
      "resources.api.health_check.return_code",
      "resources.api.health_check.scheme",
    ]);
    expect(pathsOf(file({ api: app({ health_check: { type: "cmd" } }) }))).toEqual([
      "resources.api.health_check.command",
    ]);
    expect(pathsOf(file({ api: app({ health_check: { path: "/" } }) }))).toEqual([
      "resources.api.health_check.port",
    ]);
  });

  test("storages", () => {
    expect(
      pathsOf(
        file({
          api: app({
            storages: {
              a: { mount: "/data", host_path: "/srv" },
              b: { mount: "relative" },
              Bad_Name: { mount: "/x" },
              c: { mount: "/data" },
              d: { mount: "/e", external: true },
              e: {},
            },
          }),
        }),
      ).sort(),
    ).toEqual([
      "resources.api.storages.Bad_Name",
      "resources.api.storages.a.host_path",
      "resources.api.storages.b.mount",
      "resources.api.storages.c.mount",
      "resources.api.storages.d.external",
      "resources.api.storages.e.mount",
    ]);
  });

  test("files", () => {
    expect(
      pathsOf(
        file({
          api: app({
            files: {
              "/etc/a": { content: "x", is_host_file: true },
              "/etc/b": { content: "x", chown: "1000" },
              "etc/c": { content: "x" },
              "/etc/d": { content: "x", chmod: "rwx" },
              "/etc/e": { content: "x", is_directory: true },
            },
          }),
        }),
      ).sort(),
    ).toEqual([
      'resources.api.files["/etc/a"].is_host_file',
      'resources.api.files["/etc/b"].chown',
      'resources.api.files["/etc/d"].chmod',
      'resources.api.files["/etc/e"].content',
      'resources.api.files["etc/c"]',
    ]);
  });

  test("restart", () => {
    const restartOf = (restart: unknown) =>
      (parseOk(file({ api: app({ restart }) })).resources["api"] as ApplicationResource).restart;
    expect(restartOf(undefined)).toBe("always");
    expect(restartOf({ max_count: 0 })).toBe("no");
    expect(restartOf({ max_count: 3 })).toBe("on-failure");
    expect(pathsOf(file({ api: app({ restart: "always" }) }))).toEqual(["resources.api.restart"]);
  });
});

describe("variables", () => {
  const envIssues = (env: Record<string, unknown>) => pathsOf(file({ api: app({ env }) }));

  test("exactly one form", () => {
    expect(envIssues({ A: {} })).toEqual(["resources.api.env.A"]);
    expect(envIssues({ A: { value: "x", required: true } })).toEqual(["resources.api.env.A"]);
  });

  test("required must be true", () => {
    expect(envIssues({ A: { required: false } })).toEqual(["resources.api.env.A.required"]);
  });

  test("generate kinds, length and rotation", () => {
    expect(envIssues({ A: { generate: "hex" } })).toEqual(["resources.api.env.A.generate"]);
    expect(envIssues({ A: { generate: "password", length: 4 } })).toEqual([
      "resources.api.env.A.length",
    ]);
    expect(envIssues({ A: { generate: "uuid", rotation: -1 } })).toEqual([
      "resources.api.env.A.rotation",
    ]);
    expect(envIssues({ A: { value: "x", length: 10 } })).toEqual(["resources.api.env.A.length"]);
  });

  test("refs", () => {
    parseOk(file({ api: app({ env: { A: { ref: "team.X" }, B: { ref: "environment.Y" } } }) }));
    for (const scope of ["vault", "server", "project"]) {
      const issues = issuesOf(file({ api: app({ env: { A: { ref: `${scope}.X` } } }) }));
      expect(issues).toEqual([
        { path: "resources.api.env.A.ref", message: expect.stringContaining(`${scope}.X`) },
      ]);
    }
    expect(envIssues({ A: { ref: "resource.db.password" } })).toEqual(["resources.api.env.A.ref"]);
    expect(envIssues({ A: { ref: "resource.db.internal_url" } })).toEqual([
      "resources.api.env.A.ref",
    ]);
    expect(envIssues({ A: { ref: "resource.api.host" } })).toEqual(["resources.api.env.A.ref"]);
  });

  test("preview is rejected", () => {
    expect(envIssues({ A: { value: "x", preview: { value: "y" } } })).toEqual([
      "resources.api.env.A.preview",
    ]);
  });

  test("containers only for services", () => {
    expect(envIssues({ A: { value: "x", containers: ["app"] } })).toEqual([
      "resources.api.env.A.containers",
    ]);
  });

  test("invalid names and flag types", () => {
    expect(envIssues({ "1A": { value: "x" }, B: { value: "x", buildtime: "yes" } })).toEqual([
      'resources.api.env["1A"]',
      "resources.api.env.B.buildtime",
    ]);
  });
});

describe("service", () => {
  test("x-memory is required, with a default", () => {
    const { "x-memory": _m, ...noMemory } = service();
    expect(pathsOf(file({ s: noMemory }))).toEqual(["resources.s.x-memory.default"]);
    expect(pathsOf(file({ s: service({ "x-memory": { web: "1g" } }) }))).toEqual([
      "resources.s.x-memory.default",
    ]);
    expect(pathsOf(file({ s: service({ "x-memory": { default: "big" } }) }))).toEqual([
      "resources.s.x-memory.default",
    ]);
  });

  test("exactly one of template and compose", () => {
    expect(pathsOf(file({ s: service({ compose: "services: {}" }) }))).toEqual(["resources.s"]);
    const { template: _t, ...neither } = service();
    expect(pathsOf(file({ s: neither }))).toEqual(["resources.s"]);
    const compose = parseOk(file({ s: { ...neither, compose: "services:\n  web: {}\n" } }))
      .resources["s"] as ServiceResource;
    expect(compose.compose).toContain("web");
  });

  test.each([
    "connect_to_docker_network",
    "scheduled_tasks",
    "storage_backups",
    "tags",
    "maintenance",
    "secret_manager",
    "settings",
    "destination",
    "limits",
  ])("rejects %s", (key) => {
    expect(pathsOf(file({ s: service({ [key]: key === "tags" ? ["a"] : {} }) })).length).toBe(1);
  });

  test("per-service overrides accept domains only", () => {
    expect(
      pathsOf(
        file({
          s: service({ services: { web: { domains: ["https://a.com"], public_port: 80 } } }),
        }),
      ),
    ).toEqual(["resources.s.services.web.public_port"]);
  });
});

describe("databases", () => {
  test.each([
    ["public", { enabled: true, port: 5432 }],
    ["ssl", { enabled: true }],
    ["docker_run_options", "--cap-add ALL"],
    ["storage_backups", {}],
    ["files", {}],
    ["secret_manager", { token: "t" }],
    ["settings", {}],
    ["destination", "d"],
    ["tags", ["a"]],
  ])("rejects %s", (key, value) => {
    const paths = pathsOf(file({ db: pg({ [key]: value }) }));
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p.startsWith(`resources.db.${key}`)).toBe(true);
  });

  test("disabled public and ssl blocks are accepted", () => {
    parseOk(file({ db: pg({ public: { enabled: false, port: null }, ssl: { enabled: false } }) }));
  });

  test("limits.memory is required", () => {
    expect(pathsOf(file({ db: { type: "postgresql" } }))).toEqual(["resources.db.limits.memory"]);
    expect(pathsOf(file({ c: { type: "redis" } }))).toEqual(["resources.c.limits.memory"]);
  });

  test("redis has no credentials or init_scripts", () => {
    expect(
      pathsOf(file({ c: redis({ credentials: { user: "a" }, init_scripts: ["x"] }) })).sort(),
    ).toEqual(["resources.c.credentials", "resources.c.init_scripts"]);
  });

  test("backups", () => {
    expect(
      pathsOf(
        file({
          db: pg({
            backups: [
              { frequency: "sometimes", s3_storage: "s" },
              { frequency: "daily" },
              { frequency: "daily", s3_storage: "s", save_s3: false, retention_local_days: 3 },
              { frequency: "daily", s3_storage: "s", databases: "a,b" },
            ],
          }),
        }),
      ).sort(),
    ).toEqual([
      "resources.db.backups[0].frequency",
      "resources.db.backups[1].s3_storage",
      "resources.db.backups[2].retention_local_days",
      "resources.db.backups[2].save_s3",
      "resources.db.backups[3].databases",
    ]);
    const disabled = parseOk(
      file({ db: pg({ backups: [{ frequency: "daily", s3_storage: "s", enabled: false }] }) }),
    ).resources["db"] as DatabaseResource;
    expect(disabled.backups).toEqual([]);
  });

  test("reserved variables and storages", () => {
    expect(
      pathsOf(
        file({
          db: pg({
            env: { POSTGRES_PASSWORD: { value: "x" } },
            storages: { data: { mount: "/x" }, logs: { mount: "/var/lib/postgresql/data" } },
          }),
        }),
      ).sort(),
    ).toEqual([
      "resources.db.env.POSTGRES_PASSWORD",
      "resources.db.storages.data",
      "resources.db.storages.logs.mount",
    ]);
  });

  test("postgres config keys", () => {
    expect(
      pathsOf(file({ db: pg({ config: { file: "x", initdb_args: "--data-checksums" } }) })),
    ).toEqual(["resources.db.config.initdb_args"]);
  });

  test("credentials", () => {
    expect(
      pathsOf(file({ db: pg({ credentials: { user: "bad user", password: "x" } }) })).sort(),
    ).toEqual(["resources.db.credentials.password", "resources.db.credentials.user"]);
    const db = parseOk(file({ db: pg() })).resources["db"] as DatabaseResource;
    expect(db.credentials).toEqual({ user: "postgres", database: "postgres" });
  });

  test("health_check timings", () => {
    const db = parseOk(file({ db: pg({ health_check: { enabled: false } }) })).resources[
      "db"
    ] as DatabaseResource;
    expect(db.healthCheckEnabled).toBe(false);
    expect(pathsOf(file({ db: pg({ health_check: { path: "/" } }) }))).toEqual([
      "resources.db.health_check.path",
    ]);
  });
});

describe("environments", () => {
  test("rejects import, empty environments, duplicate branches and missing branch", () => {
    expect(
      pathsOf(
        file(
          { api: app() },
          {
            environments: {
              production: { branch: "main", import: [{ to: "api", uuid: "x" }] },
              staging: { branch: "main" },
              dev: {},
              Bad: { branch: "b" },
            },
          },
        ),
      ).sort(),
    ).toEqual([
      "environments.Bad",
      "environments.dev.branch",
      "environments.production.import",
      "environments.staging.branch",
    ]);
    expect(pathsOf(file({ api: app() }, { environments: {} }))).toEqual(["environments"]);
  });

  test("issues that only an override causes are reported under the environment", () => {
    const issues = issuesOf(
      file(
        { api: app({ limits: { memory: "nope" } }) },
        {
          environments: {
            staging: {
              branch: "staging",
              resources: { api: { labels: "x", limits: { memory: "nope" } } },
            },
          },
        },
      ),
    );
    expect(issues.map((i) => i.path).sort()).toEqual([
      "environments.staging.resources.api.labels",
      "resources.api.limits.memory",
    ]);
  });
});
