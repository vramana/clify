/** Golden tests: real Coolify templates compiled with fixed inputs. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { analyzeCompose } from "../src/index.ts";
import {
  assertValidGroup,
  compile,
  container,
  fixture,
  input,
  type Plain,
  template,
} from "./helpers.ts";

const build = (slug: string, domains: Record<string, ReadonlyArray<string>>): Plain => {
  const entry =
    slug === "plausible" ? { compose: fixture("plausible.yaml"), port: 8000 } : template(slug);
  const c = compile(input(entry.compose, { slug, domains, defaultPort: entry.port! }));
  assertValidGroup(c.group);
  return c;
};

describe("plausible (raw template, ignored in the catalog)", () => {
  const c = build("plausible", { plausible: ["https://stats.acme.com"] });

  test("main service gets the `# port` default and the route", () => {
    expect(c.routes).toEqual([
      { hostname: "stats.acme.com", service: "plausible", containerPort: 8000, hostPort: 28000 },
    ]);
    const app = container(c, "plausible");
    expect(app.env["BASE_URL"]).toBe("https://stats.acme.com");
    expect(app.command).toEqual([
      "sh",
      "-c",
      "sleep 10 && /entrypoint.sh db createdb && /entrypoint.sh db migrate && /entrypoint.sh run",
    ]);
    expect(app.secretEnv["DATABASE_URL"]).toMatch(
      /^postgres:\/\/userX\w+:passwordX\w+@plausible-db:5432\/plausible-db$/,
    );
    expect(app.secretEnv["SECRET_KEY_BASE"]).toHaveLength(64);
    expect(atob(app.secretEnv["TOTP_VAULT_KEY"]!)).toHaveLength(32);
    expect(app.dependsOn).toEqual([
      { name: "plausible-db", condition: "healthy" },
      { name: "plausible-events-db", condition: "healthy" },
    ]);
  });

  test("databases, escaped healthchecks and config files", () => {
    const db = container(c, "plausible-db");
    expect(db.oomPriority).toBe("database");
    expect(db.healthcheck?.test).toEqual([
      "CMD-SHELL",
      "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}",
    ]);
    const events = container(c, "plausible-events-db");
    expect(events.oomPriority).toBe("database");
    expect(events.files.map((f) => f.target)).toEqual([
      "/etc/clickhouse-server/config.d/logs.xml",
      "/etc/clickhouse-server/config.d/ipv4-only.xml",
      "/etc/clickhouse-server/config.d/low-resources.xml",
      "/etc/clickhouse-server/users.d/default-profile-low-resources-overrides.xml",
    ]);
    expect(atob(events.files[1]!.contentBase64)).toBe(
      "<clickhouse><listen_host>0.0.0.0</listen_host></clickhouse>",
    );
    expect(c).toMatchSnapshot();
  });
});

describe("ghost", () => {
  const c = build("ghost", { ghost: ["https://blog.acme.com"] });

  test("shares one MySQL user and password with the database", () => {
    const ghost = container(c, "ghost");
    const mysql = container(c, "mysql");
    expect(ghost.env["url"]).toBe("https://blog.acme.com");
    expect(ghost.env["database__connection__user"]).toBe(mysql.env["MYSQL_USER"]!);
    expect(ghost.secretEnv["database__connection__password"]).toBe(
      mysql.secretEnv["MYSQL_PASSWORD"]!,
    );
    // ${MYSQL_DATABASE-ghost} on one side and bare ${MYSQL_DATABASE} on the other agree.
    expect(ghost.env["database__connection__database"]).toBe("ghost");
    expect(mysql.env["MYSQL_DATABASE"]).toBe("ghost");
    expect(ghost.ports).toEqual([{ containerPort: 2368, hostPort: 22368 }]);
    expect(c.group.volumes.map((v) => v.name)).toEqual([
      "svc-prod-ghost-content-data",
      "svc-prod-ghost-mysql-data",
    ]);
    expect(Object.keys(c.generated).sort()).toEqual([
      "SERVICE_PASSWORD_MYSQL",
      "SERVICE_PASSWORD_MYSQLROOT",
      "SERVICE_USER_MYSQL",
    ]);
    expect(c).toMatchSnapshot();
  });
});

describe("n8n", () => {
  const c = build("n8n", { n8n: ["https://n8n.acme.com"] });

  test("URL and host forms, runner token shared as a secret", () => {
    const n8n = container(c, "n8n");
    expect(n8n.env["WEBHOOK_URL"]).toBe("https://n8n.acme.com");
    expect(n8n.env["N8N_EDITOR_BASE_URL"]).toBe("https://n8n.acme.com");
    expect(n8n.env["N8N_PROTOCOL"]).toBe("https");
    const runners = container(c, "task-runners");
    expect(runners.secretEnv["N8N_RUNNERS_AUTH_TOKEN"]).toBe(
      n8n.secretEnv["N8N_RUNNERS_AUTH_TOKEN"]!,
    );
    expect(runners.dependsOn).toEqual([{ name: "n8n", condition: "started" }]);
    expect(runners.ports).toEqual([]);
    expect(c.routes).toEqual([
      { hostname: "n8n.acme.com", service: "n8n", containerPort: 5678, hostPort: 25678 },
    ]);
    expect(c).toMatchSnapshot();
  });
});

describe("uptime-kuma", () => {
  test("single service with a port-suffixed URL", () => {
    const c = build("uptime-kuma", { "uptime-kuma": ["https://status.acme.com"] });
    const kuma = container(c, "uptime-kuma");
    expect(kuma.ports).toEqual([{ containerPort: 3001, hostPort: 23001 }]);
    expect(kuma.mounts).toEqual([
      { volume: "svc-prod-uptime-kuma-data", target: "/app/data", readOnly: false },
    ]);
    expect(kuma.healthcheck).toEqual({
      test: ["CMD-SHELL", "extra/healthcheck"],
      intervalSec: 5,
      timeoutSec: 5,
      retries: 10,
      startPeriodSec: 0,
    });
    expect(c).toMatchSnapshot();
  });
});

describe("authentik", () => {
  const entry = template("authentik");

  test("the optional docker socket is dropped, not refused", () => {
    const a = Effect.runSync(analyzeCompose(entry.compose, entry.port, { slug: "authentik" }));
    expect(a.unsupported).toEqual([]);
    expect(a.warnings).toEqual([
      "authentik-worker: dropped optional socket mount /var/run/docker.sock",
    ]);
    const plain = Effect.runSync(analyzeCompose(entry.compose, entry.port));
    expect(plain.unsupported).toEqual([
      "authentik-worker: mounts a container socket (/var/run/docker.sock)",
    ]);
  });

  test("server and worker share relative binds as group volumes", () => {
    const c = build("authentik", { "authentik-server": ["https://auth.acme.com"] });
    const server = container(c, "authentik-server");
    const worker = container(c, "authentik-worker");
    expect(server.image).toBe("ghcr.io/goauthentik/server:2026.8.5");
    expect(server.command).toEqual(["server"]);
    expect(worker.command).toEqual(["worker"]);
    expect(worker.user).toBe("root");
    expect(worker.mounts.map((m) => m.target)).not.toContain("/var/run/docker.sock");
    expect(server.mounts.find((m) => m.target === "/data")?.volume).toBe("svc-prod-data");
    expect(worker.mounts.find((m) => m.target === "/data")?.volume).toBe("svc-prod-data");
    expect(server.secretEnv["AUTHENTIK_SECRET_KEY"]).toHaveLength(64);
    expect(server.ports).toEqual([{ containerPort: 9000, hostPort: 29000 }]);
    expect(c.routes).toEqual([
      {
        hostname: "auth.acme.com",
        service: "authentik-server",
        containerPort: 9000,
        hostPort: 29000,
      },
    ]);
    expect(c).toMatchSnapshot();
  });
});
