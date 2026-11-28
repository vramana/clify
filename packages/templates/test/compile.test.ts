import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { analyzeCompose, compileService } from "../src/index.ts";
import { assertValidGroup, compile, compileError, container, input } from "./helpers.ts";

const analyze = (yaml: string, port?: number, slug?: string) =>
  Effect.runSync(analyzeCompose(yaml, port, slug === undefined ? {} : { slug }));

describe("magic values", () => {
  const yaml = `
services:
  app:
    image: app:1
    environment:
      - SERVICE_URL_APP_3000
      - BASE_URL=\${SERVICE_URL_APP}
      - HOST=\${SERVICE_FQDN_APP}
      - PORTED=\${SERVICE_URL_APP_3000}
      - DB_USER=\${SERVICE_USER_DB}
      - DB_PASS=\${SERVICE_PASSWORD_DB}
      - DSN=postgres://\${SERVICE_USER_DB}:\${SERVICE_PASSWORD_DB}@db:5432/app
      - KEY=\${SERVICE_BASE64_64_KEY}
      - REAL=\${SERVICE_REALBASE64_KEY}
      - HEX=\${SERVICE_HEX_32_KEY}
      - LOWER=\${SERVICE_LOWERCASEUSER_X}
      - DBHOST=\${SERVICE_NAME_DB}
      - PLAIN=hello
  db:
    image: postgres:16
    environment:
      POSTGRES_USER: \${SERVICE_USER_DB}
      POSTGRES_PASSWORD: \${SERVICE_PASSWORD_DB}
`;

  test("URL/FQDN forms come from the service's first domain", () => {
    const c = compile(
      input(yaml, { domains: { app: ["https://app.acme.com", "https://b.acme.com"] } }),
    );
    const app = container(c, "app");
    expect(app.env["SERVICE_URL_APP_3000"]).toBe("https://app.acme.com");
    expect(app.env["BASE_URL"]).toBe("https://app.acme.com");
    expect(app.env["HOST"]).toBe("app.acme.com");
    expect(app.env["PORTED"]).toBe("https://app.acme.com");
    expect(app.env["DBHOST"]).toBe("db");
    expect(app.env["PLAIN"]).toBe("hello");
    expect(c.routes).toEqual([
      { hostname: "app.acme.com", service: "app", containerPort: 3000, hostPort: 23000 },
      { hostname: "b.acme.com", service: "app", containerPort: 3000, hostPort: 23000 },
    ]);
    expect(app.ports).toEqual([{ containerPort: 3000, hostPort: 23000 }]);
  });

  test("secrets go to secretEnv, users and URLs stay plain", () => {
    const c = compile(input(yaml, { domains: { app: ["https://app.acme.com"] } }));
    const app = container(c, "app");
    expect(app.env["DB_USER"]).toBe("userXuserXuserXu");
    expect(app.secretEnv["DB_PASS"]).toHaveLength(32);
    expect(app.secretEnv["DSN"]).toBe(
      `postgres://userXuserXuserXu:${app.secretEnv["DB_PASS"]}@db:5432/app`,
    );
    expect(app.secretEnv["KEY"]).toHaveLength(64);
    expect(app.secretEnv["HEX"]).toMatch(/^[0-9a-f]{32}$/);
    expect(atob(app.secretEnv["REAL"]!)).toHaveLength(32);
    expect(app.env["LOWER"]).toBe("userxuserxuserxu");
    expect(app.env["DB_PASS"]).toBeUndefined();
    const db = container(c, "db");
    expect(db.secretEnv["POSTGRES_PASSWORD"]).toBe(app.secretEnv["DB_PASS"]!);
    expect(db.oomPriority).toBe("database");
    expect(app.oomPriority).toBe("app");
  });

  test("stored values are reused and only new ones are reported", () => {
    const c = compile(
      input(yaml, { stored: { SERVICE_PASSWORD_DB: "kept", SERVICE_USER_DB: "alice" } }),
    );
    expect(container(c, "db").secretEnv["POSTGRES_PASSWORD"]).toBe("kept");
    expect(container(c, "db").env["POSTGRES_USER"]).toBe("alice");
    expect(Object.keys(c.generated).sort()).toEqual([
      "SERVICE_BASE64_64_KEY",
      "SERVICE_HEX_32_KEY",
      "SERVICE_LOWERCASEUSER_X",
      "SERVICE_REALBASE64_KEY",
    ]);
  });

  test("no domain leaves URL variables unset, so defaults apply", () => {
    const c = compile(
      input(`
services:
  app:
    image: app:1
    environment:
      - SERVICE_URL_APP_80
      - A=\${SERVICE_URL_APP:-http://localhost}
      - B=\${SERVICE_URL_APP}
`),
    );
    const app = container(c, "app");
    expect(app.env["A"]).toBe("http://localhost");
    expect(app.env["B"]).toBe("");
    expect(app.env["SERVICE_URL_APP_80"]).toBeUndefined();
    expect(c.routes).toEqual([]);
  });

  test("user variables win and are injected; secretEnv is secret", () => {
    const c = compile(
      input(
        `
services:
  app:
    image: app:\${TAG:-1}
    environment:
      - MODE=\${MODE:-dev}
      - TOKEN=\${TOKEN}
      - HARD=compose
      - FROM_ENV
`,
        {
          env: {
            "*": { MODE: "prod", EXTRA: "x" },
            app: { TAG: "2", HARD: "user", FROM_ENV: "e" },
          },
          secretEnv: { app: { TOKEN: "t0k" } },
        },
      ),
    );
    const app = container(c, "app");
    expect(app.image).toBe("app:2");
    expect(app.env["MODE"]).toBe("prod");
    expect(app.env["EXTRA"]).toBe("x");
    expect(app.env["HARD"]).toBe("user");
    expect(app.env["FROM_ENV"]).toBe("e");
    expect(app.secretEnv["TOKEN"]).toBe("t0k");
    expect(app.env["TOKEN"]).toBeUndefined();
  });

  test("required variables fail the compile", () => {
    expect(
      compileError(
        input(`
services:
  app:
    image: app:1
    environment:
      - KEY=\${LICENSE_KEY:?a license key is required}
`),
      ),
    ).toContain("LICENSE_KEY is not set: a license key is required");
  });

  test("Supabase keys are JWTs signed with SERVICE_PASSWORD_JWT", async () => {
    const c = await Effect.runPromise(
      compileService(
        input(`
services:
  kong:
    image: kong:3
    environment:
      - JWT_SECRET=\${SERVICE_PASSWORD_JWT}
      - ANON=\${SERVICE_SUPABASEANON_KEY}
      - SERVICE=\${SERVICE_SUPABASESERVICE_KEY}
`),
      ),
    );
    const kong = container(c, "kong");
    const [header, payload] = kong.secretEnv["ANON"]!.split(".");
    const json = (part: string) =>
      JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    expect(json(header!)).toEqual({ typ: "JWT", alg: "HS256" });
    expect(json(payload!)).toMatchObject({
      iss: "supabase",
      role: "anon",
    });
    expect(c.generated["SERVICE_SUPABASESERVICE_KEY"]).toBe(kong.secretEnv["SERVICE"]!);
  });
});

describe("volumes", () => {
  const yaml = `
services:
  app:
    image: app:1
    volumes:
      - data:/data
      - ./config:/config:ro
      - ./nested/dir:/nested
      - /etc/localtime:/etc/localtime:ro
      - /cache
      - type: bind
        source: ./app.conf
        target: /etc/app.conf
        content: |
          key = value
      - type: bind
        source: ./empty-dir
        target: /srv
        is_directory: true
      - type: bind
        source: ./empty.txt
        target: /srv/empty.txt
        isDirectory: false
      - type: tmpfs
        target: /tmp
  worker:
    image: app:1
    volumes_from:
      - app:ro
volumes:
  data:
`;

  test("named and relative binds become group volumes, content becomes files", () => {
    const c = compile(input(yaml));
    const app = container(c, "app");
    expect(app.mounts).toEqual([
      { volume: "svc-prod-data", target: "/data", readOnly: false },
      { volume: "svc-prod-config", target: "/config", readOnly: true },
      { volume: "svc-prod-nested-dir", target: "/nested", readOnly: false },
      { volume: "svc-prod-app-cache", target: "/cache", readOnly: false },
      { volume: "svc-prod-empty-dir", target: "/srv", readOnly: false },
    ]);
    expect(app.files).toEqual([
      {
        target: "/etc/app.conf",
        contentBase64: btoa("key = value\n"),
        isDirectory: false,
        mode: 0o644,
      },
      { target: "/srv/empty.txt", contentBase64: "", isDirectory: false, mode: 0o644 },
    ]);
    expect(c.group.volumes.map((v) => v.name).sort()).toEqual([
      "svc-prod-app-cache",
      "svc-prod-config",
      "svc-prod-data",
      "svc-prod-empty-dir",
      "svc-prod-nested-dir",
    ]);
    const worker = container(c, "worker");
    expect(worker.mounts.every((m) => m.readOnly)).toBe(true);
    expect(worker.mounts).toHaveLength(5);
    assertValidGroup(c.group);
  });

  test("host paths, sockets and their template allowances", () => {
    const socket = `
services:
  worker:
    image: w:1
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
`;
    expect(analyze(socket).unsupported).toEqual([
      "worker: mounts a container socket (/var/run/docker.sock)",
    ]);
    const allowed = analyze(socket, undefined, "authentik");
    expect(allowed.unsupported).toEqual([]);
    expect(allowed.warnings).toEqual([
      "worker: dropped optional socket mount /var/run/docker.sock",
    ]);
    expect(container(compile(input(socket, { slug: "authentik" })), "worker").mounts).toEqual([]);

    expect(
      analyze(`
services:
  a:
    image: a:1
    volumes:
      - /srv/data:/data
      - type: bind
        source: /run/podman/podman.sock
        target: /sock
      - /dev/null:/dev/null
`).unsupported,
    ).toEqual([
      "a: mounts a host path (/srv/data)",
      "a: mounts a container socket (/run/podman/podman.sock)",
    ]);
  });
});

describe("depends_on, healthcheck, restart and limits", () => {
  const yaml = `
services:
  my_app:
    image: app:1
    restart: unless-stopped
    read_only: true
    cap_add: [CHOWN]
    command: sh -c "migrate && serve"
    entrypoint: ["/init"]
    working_dir: /app
    user: 1000:1000
    depends_on:
      db.primary:
        condition: service_healthy
      cache:
        condition: service_started
      migrate:
        condition: service_completed_successfully
    healthcheck:
      test: curl -f http://127.0.0.1/health
      interval: 1m30s
      timeout: 10s
      start_period: 45s
    deploy:
      resources:
        limits:
          memory: 1g
          cpus: "0.5"
  db.primary:
    image: docker.io/library/mariadb:11
    healthcheck:
      test: ["CMD", "healthcheck.sh", "--connect"]
      interval: 5s
      timeout: 20s
      retries: 10
  cache:
    image: valkey/valkey:8
    healthcheck:
      disable: true
  migrate:
    image: app:1
    restart: "no"
    exclude_from_hc: true
`;

  test("maps Compose fields to the container spec", () => {
    const c = compile(input(yaml, { memory: { defaultMb: 256, perService: { cache: 64 } } }));
    assertValidGroup(c.group);
    expect(c.group.containers.map((x) => x.name)).toEqual([
      "my-app",
      "db-primary",
      "cache",
      "migrate",
    ]);
    const app = container(c, "my-app");
    expect(app.dependsOn).toEqual([
      { name: "db-primary", condition: "healthy" },
      { name: "cache", condition: "started" },
      { name: "migrate", condition: "started" },
    ]);
    expect(app.healthcheck).toEqual({
      test: ["CMD-SHELL", "curl -f http://127.0.0.1/health"],
      intervalSec: 90,
      timeoutSec: 10,
      retries: 3,
      startPeriodSec: 45,
    });
    expect(app.restart).toBe("always");
    expect(app.readOnlyRootfs).toBe(true);
    expect(app.capAdd).toEqual(["CHOWN"]);
    expect(app.command).toEqual(["sh", "-c", "migrate && serve"]);
    expect(app.entrypoint).toEqual(["/init"]);
    expect(app.workingDir).toBe("/app");
    expect(app.user).toBe("1000:1000");
    expect(app.memoryMaxMb).toBe(1024);
    expect(app.cpus).toBe(0.5);
    expect(app.aliases).toEqual(["svc-my-app"]);
    expect(container(c, "db-primary").oomPriority).toBe("database");
    expect(container(c, "db-primary").memoryMaxMb).toBe(256);
    expect(container(c, "cache").memoryMaxMb).toBe(64);
    expect(container(c, "cache").healthcheck).toBeUndefined();
    expect(container(c, "cache").oomPriority).toBe("database");
    const migrate = container(c, "migrate");
    expect(migrate.restart).toBe("no");
    expect(migrate.excludeFromHealth).toBe(true);
    expect(c.group).toMatchObject({ id: "svc-prod", kind: "service", envNetwork: "env-prod" });
  });

  test("short-form depends_on and unknown services", () => {
    const c = compile(
      input("services:\n  a:\n    image: a\n    depends_on: [b]\n  b:\n    image: b\n"),
    );
    expect(container(c, "a").dependsOn).toEqual([{ name: "b", condition: "started" }]);
    expect(
      compileError(input("services:\n  a:\n    image: a\n    depends_on: [nope]\n")),
    ).toContain("depends on unknown service nope");
  });
});

describe("policy analysis", () => {
  test("rejects what the policy forbids", () => {
    const a = analyze(`
services:
  a:
    image: a
    network_mode: host
    pid: host
    privileged: true
    devices: ["/dev/net/tun"]
    cap_add: [NET_ADMIN, SYS_TIME, CHOWN]
  b:
    build: .
  c:
    image: c
    ports: ["53:53/udp"]
  d:
    image: d
    ports: ["25565:25565"]
`);
    expect(a.unsupported).toEqual([
      "a: uses the host network (network_mode: host)",
      "a: uses the host PID namespace (pid: host)",
      "a: runs privileged (privileged: true)",
      "a: maps host devices (devices:)",
      "a: adds capability NET_ADMIN",
      "a: adds capability SYS_TIME",
      "b: builds an image (build:)",
      "c: publishes a UDP port (53)",
      "d: needs published TCP port 25565 without an HTTP URL",
    ]);
    expect(compileError(input("services:\n  b:\n    build: .\n"))).toContain("builds an image");
  });

  test("published ports that duplicate an HTTP URL are dropped", () => {
    const yaml = `
services:
  web:
    image: web
    environment: [SERVICE_URL_WEB]
    ports: ["8080:80", "2222:22"]
`;
    const a = analyze(yaml, 3000);
    expect(a.unsupported).toEqual([]);
    // The first Compose port wins over `# port`, as in Coolify's getRequiredPort.
    expect(a.services).toEqual([{ name: "web", image: "web", httpPorts: [80] }]);
    expect(a.warnings).toEqual(["web: dropped published TCP port 22"]);
    expect(container(compile(input(yaml, { defaultPort: 3000 })), "web").ports).toEqual([
      { containerPort: 80, hostPort: 20080 },
    ]);
  });

  test("ports come from suffixes, then Compose ports, then the template default", () => {
    const a = analyze(
      `
services:
  api:
    image: api
    environment:
      - SERVICE_URL_API_8000=/api
      - SERVICE_FQDN_API_9000
  main:
    image: main
    environment:
      - SERVICE_URL_MAIN
  self:
    image: self
    expose: ["4000"]
    environment:
      - URL=\${SERVICE_URL_SELF}
  other:
    image: other
    environment:
      - API=\${SERVICE_URL_API}
`,
      5000,
    );
    expect(a.services.map((s) => [s.name, s.httpPorts])).toEqual([
      ["api", [8000, 9000]],
      ["main", [5000]],
      ["self", [4000]],
      ["other", []],
    ]);
  });

  test("a copied declaration does not give the copying service a URL", () => {
    const a = analyze(`
services:
  app:
    image: app
    environment: [SERVICE_URL_APP_3000]
  worker:
    image: app
    environment: [SERVICE_URL_APP_3000]
`);
    expect(a.services.map((s) => s.httpPorts)).toEqual([[3000], []]);
  });

  test("path routes and declared paths (Appwrite style)", () => {
    const yaml = `
services:
  api:
    image: api
    environment:
      - SERVICE_URL_APPWRITE=/v1
      - DOMAIN=\${SERVICE_FQDN_APPWRITE}
  console:
    image: console
    environment:
      - SERVICE_URL_APPWRITE_3000=/
`;
    const c = compile(
      input(yaml, {
        defaultPort: 80,
        domains: { api: ["https://aw.acme.com"], console: ["https://aw.acme.com"] },
      }),
    );
    expect(c.routes).toEqual([
      { hostname: "aw.acme.com", service: "api", containerPort: 80, hostPort: 20080, path: "/v1" },
      { hostname: "aw.acme.com", service: "console", containerPort: 3000, hostPort: 23000 },
    ]);
    // The last declaration (console) owns SERVICE_URL_APPWRITE, as in Coolify.
    expect(container(c, "api").env["DOMAIN"]).toBe("aw.acme.com");
  });

  test("a domain port must be one of the service's HTTP ports", () => {
    const yaml = "services:\n  a:\n    image: a\n    environment: [SERVICE_URL_A_3000]\n";
    expect(compileError(input(yaml, { domains: { a: ["https://a.acme.com:4000"] } }))).toContain(
      "not an HTTP port",
    );
    expect(compile(input(yaml, { domains: { a: ["https://a.acme.com:3000"] } })).routes).toEqual([
      { hostname: "a.acme.com", service: "a", containerPort: 3000, hostPort: 23000 },
    ]);
  });

  test("invalid YAML and Compose files are TemplateErrors", () => {
    expect(compileError(input("services: [nope"))).toContain("invalid YAML");
    expect(compileError(input("version: 3"))).toContain("invalid Compose file");
  });
});
