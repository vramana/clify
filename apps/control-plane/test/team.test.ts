import { describe, expect, test } from "bun:test";
import type { EnvVarSpec, Resource } from "@clify/config";
import type { Link } from "../src/contracts.ts";
import type { TemplatesApi } from "../src/team/services.ts";
import { onPullRequest, onPush, approve, reject } from "../src/team/plan.ts";
import * as servers from "../src/team/servers.ts";
import * as settings from "../src/team/settings.ts";
import * as team from "../src/team/team.ts";
import {
  type Harness,
  app,
  configFile,
  fakeTemplates,
  makeHarness,
  postgres,
  report,
} from "./team-harness.ts";

const REPO = "acme/api";
const ACCOUNT = "0123456789abcdef0123456789abcdef";

const required: EnvVarSpec = { kind: "required", buildtime: false, runtime: true, containers: [] };
const ref = (r: string): EnvVarSpec => ({
  kind: "ref",
  ref: r,
  buildtime: false,
  runtime: true,
  containers: [],
});

const setup = async (options: { cloudflare?: boolean; templates?: TemplatesApi } = {}) => {
  const h = await makeHarness(options.templates ? { templates: options.templates } : {});
  await h.run(team.init({ teamId: "t_1", name: "Acme" }));
  if (options.cloudflare !== false) {
    await h.run(settings.setCloudflare({ apiToken: "cf-secret-token", accountId: ACCOUNT }));
  }
  h.db.servers.add({ id: "srv_a", name: "web-1", tunnelId: "tun-a", createdAt: 0 });
  h.db.servers.add({ id: "srv_b", name: "db-1", tunnelId: "tun-b", createdAt: 0 });
  const link: Link = {
    id: "lnk_aaaaaaaa000000000000",
    repository: REPO,
    installationId: 7,
    path: "coolify.json",
    defaultServerId: "srv_a",
    createdAt: 0,
  };
  h.db.links.add(link);
  return { h, link };
};

let shaCounter = 0;
const push = async (h: Harness, resources: Record<string, Resource>, branch = "main") => {
  const sha = `${String(++shaCounter).padStart(7, "0")}${"f".repeat(33)}`;
  h.github.putFile(REPO, sha, "coolify.json", configFile(resources));
  await h.run(
    onPush({
      installationId: 7,
      repository: REPO,
      branch,
      after: sha,
      before: "0",
      deleted: false,
    }),
  );
  return sha;
};

const finishAll = async (h: Harness, ok = true) => {
  // Drain queues, including deploys enqueued after builds succeed.
  for (let round = 0; round < 5; round++) {
    let any = false;
    for (const [id, s] of h.servers) {
      const pending = s.queue.splice(0);
      for (const q of pending) {
        any = true;
        await h.run(team.onCommandFinished(id, report(q, ok)));
        s.records.set(q.commandId, {
          id: q.commandId,
          tag: q.command._tag,
          state: ok ? "succeeded" : "failed",
          tail: [],
          createdAt: 0,
        });
      }
    }
    if (!any) break;
  }
};

const latest = (h: Harness) => h.db.revisions.list(1)[0]!;

describe("push -> plan -> apply", () => {
  test("safe changes apply automatically, build then deploy, applied state recorded", async () => {
    const { h } = await setup();
    const sha = await push(h, {
      db: postgres("db"),
      api: app("api", {
        domains: ["https://api.acme.com"],
        env: { DATABASE_URL: ref("resource.db.internal_url") },
      }),
    });
    const rev = latest(h);
    expect(rev.status).toBe("applying");
    expect(rev.changes.map((c) => c.action)).toEqual(["create", "create"]);

    const a = h.server("srv_a");
    expect(a.queue.map((q) => q.command._tag)).toEqual(["deploy", "build"]);
    const build = a.byTag("build")[0]!;
    if (build.command._tag !== "build") throw new Error();
    expect(build.command.imageTag).toBe(`localhost/clify/api-production:${sha.slice(0, 7)}`);
    expect(build.command.source.tarballUrl).toBe(
      `https://api.github.com/repos/${REPO}/tarball/${sha}`,
    );
    expect(build.command.timeoutSec).toBe(1800);
    expect(h.github.tokenRequests.at(-1)).toMatchObject({
      repositories: [REPO],
      permissions: { contents: "read" },
    });

    // Domain claimed, ingress and DNS set before anything ran.
    expect(h.directory.claims.get("api.acme.com")).toBe("t_1");
    const hostPort = a.ports.get("api-production")![0]!.hostPort;
    expect(h.cloudflare.ingress.get("tun-a")).toEqual([{ hostname: "api.acme.com", hostPort }]);
    expect(h.cloudflare.cnames.get("api.acme.com")).toBe("tun-a.cfargotunnel.com");

    expect(h.github.lastStatus(sha)?.state).toBe("pending");
    expect(h.db.journal.applied()).toHaveLength(0);

    await finishAll(h);
    expect(latest(h).status).toBe("applied");
    expect(
      h.db.journal
        .applied()
        .map((r) => r.resource.key)
        .sort(),
    ).toEqual(["api", "db"]);
    expect(h.github.lastStatus(sha)?.state).toBe("success");
    expect(h.github.lastStatus(sha)?.targetUrl).toBe(`https://clify.test/approvals#${rev.id}`);

    // The deploy that followed the build used the built image and the database connection.
    const status = await h.run(team.status);
    const api = status.resources.find((r) => r.resourceKey === "api")!;
    expect(api.lastDeploy?.ok).toBe(true);
    expect(api.domains).toEqual(["api.acme.com"]);
  });

  test("build success enqueues deploy with the built image; build failure fails the revision", async () => {
    const { h } = await setup();
    await push(h, { api: app("api") });
    const a = h.server("srv_a");
    const build = a.queue.shift()!;
    await h.run(team.onCommandFinished("srv_a", report(build, true)));
    const deploy = a.queue.shift()!;
    expect(deploy.command._tag).toBe("deploy");
    if (deploy.command._tag !== "deploy" || build.command._tag !== "build") throw new Error();
    expect(deploy.command.group.containers[0].image).toBe(build.command.imageTag);
    expect(deploy.revisionId).toBe(latest(h).id);
    await h.run(team.onCommandFinished("srv_a", report(deploy, true)));
    expect(latest(h).status).toBe("applied");

    const sha = await push(h, { api: app("api", { exposes: [4000] }) });
    const build2 = a.queue.shift()!;
    await h.run(team.onCommandFinished("srv_a", report(build2, false)));
    expect(a.queue).toHaveLength(0);
    expect(latest(h).status).toBe("failed");
    expect(latest(h).error).toContain("build of api failed");
    expect(h.github.lastStatus(sha)?.state).toBe("failure");
    // Applied state still reflects the last good revision.
    expect(
      (h.db.journal.applied()[0]!.resource.spec as unknown as { exposes: number[] }).exposes,
    ).toEqual([3000]);
  });

  test("applications are rebuilt on push even without a config change", async () => {
    const { h } = await setup();
    await push(h, { api: app("api") });
    await finishAll(h);
    await push(h, { api: app("api") });
    const rev = latest(h);
    expect(rev.changes).toEqual([]);
    expect(rev.rebuild).toEqual(["api"]);
    expect(h.server("srv_a").byTag("build")).toHaveLength(1);
  });

  test("push to an application's source repository rebuilds it in the other link", async () => {
    const { h } = await setup();
    h.github.heads.set("acme/web#main", "a".repeat(40));
    await push(h, { web: app("web", { source: { repository: "acme/web", branch: "main" } }) });
    const first = h.server("srv_a").byTag("build")[0]!;
    if (first.command._tag !== "build") throw new Error();
    expect(first.command.source.commitSha).toBe("a".repeat(40));
    await finishAll(h);
    expect(latest(h).status).toBe("applied");
    await h.run(
      onPush({
        installationId: 7,
        repository: "acme/web",
        branch: "main",
        after: "b".repeat(40),
        before: "0",
        deleted: false,
      }),
    );
    const build = h.server("srv_a").byTag("build")[0]!;
    if (build.command._tag !== "build") throw new Error();
    expect(build.command.source.commitSha).toBe("b".repeat(40));
    expect(build.command.source.tarballUrl).toContain("acme/web/tarball/");
  });
});

describe("approval", () => {
  test("destructive -> awaiting approval -> approve -> remove enqueued", async () => {
    const { h } = await setup();
    await push(h, { api: app("api", { domains: ["https://api.acme.com"] }), db: postgres("db") });
    await finishAll(h);
    await push(h, { api: app("api") });
    const rev = latest(h);
    expect(rev.status).toBe("awaiting_approval");
    expect(h.server("srv_a").queue).toHaveLength(0);
    expect((await h.run(team.status)).pendingApprovals).toBe(1);

    await h.run(approve(rev.id, "u_1", true));
    const a = h.server("srv_a");
    const remove = a.byTag("remove")[0]!;
    expect(remove.command).toEqual({
      _tag: "remove",
      groupId: "db-production" as never,
      deleteVolumes: true,
    });
    // The domain of api was dropped from its spec.
    expect(h.directory.claims.has("api.acme.com")).toBe(false);
    expect(h.cloudflare.ingress.get("tun-a")).toEqual([]);
    expect(h.cloudflare.cnames.has("api.acme.com")).toBe(false);
    await finishAll(h);
    expect(latest(h).status).toBe("applied");
    expect(h.db.journal.applied().map((r) => r.resource.key)).toEqual(["api"]);
  });

  test("reject, and approving a superseded revision is refused", async () => {
    const { h } = await setup();
    await push(h, { db: postgres("db") });
    await finishAll(h);
    await push(h, {});
    const first = latest(h);
    expect(first.status).toBe("awaiting_approval");
    await push(h, { other: postgres("other") });
    expect(h.db.revisions.get(first.id)!.status).toBe("superseded");
    expect(h.run(approve(first.id, "u_1", false))).rejects.toThrow("not awaiting approval");
    const second = latest(h);
    expect(second.status).toBe("awaiting_approval");
    await h.run(reject(second.id, "u_1"));
    expect(h.db.revisions.get(second.id)!.status).toBe("rejected");
  });
});

describe("variables", () => {
  test("missing required variables hold the revision until they are set", async () => {
    const { h, link } = await setup();
    const sha = await push(h, { api: app("api", { env: { STRIPE_KEY: required } }) });
    const rev = latest(h);
    expect(rev.status).toBe("awaiting_approval");
    expect(rev.error).toContain("api.STRIPE_KEY");
    expect(h.github.lastStatus(sha)?.state).toBe("pending");
    expect(h.server("srv_a").queue).toHaveLength(0);

    const vars = await h.run(settings.listVariables);
    expect(vars).toContainEqual({
      scope: "resource",
      linkId: link.id,
      environment: "production",
      resourceKey: "api",
      key: "STRIPE_KEY",
      isSet: false,
      required: true,
    });

    await h.run(
      team.setVariable({
        scope: "resource",
        linkId: link.id,
        environment: "production",
        resourceKey: "api",
        key: "STRIPE_KEY",
        value: "sk_live_123",
      }),
    );
    expect(latest(h).status).toBe("applying");
    const build = h.server("srv_a").byTag("build")[0]!;
    await h.run(team.onCommandFinished("srv_a", report(build, true)));
    const deploy = h.server("srv_a").byTag("deploy")[0]!;
    if (deploy.command._tag !== "deploy") throw new Error();
    expect(deploy.command.group.containers[0].secretEnv.STRIPE_KEY).toBe("sk_live_123");

    // Stored encrypted, never returned.
    const raw = JSON.stringify(h.storage.db.query("SELECT * FROM variables").all());
    expect(raw).not.toContain("sk_live_123");
    const listed = JSON.stringify(await h.run(settings.listVariables));
    expect(listed).not.toContain("sk_live_123");
  });

  test("a newer push supersedes a held revision", async () => {
    const { h } = await setup();
    await push(h, { api: app("api", { env: { A: required } }) });
    const held = latest(h);
    await push(h, { api: app("api", { env: { B: required } }) });
    expect(h.db.revisions.get(held.id)!.status).toBe("superseded");
    expect(latest(h).error).toContain("api.B");
  });
});

describe("apply validation", () => {
  test("domain conflict with another team rolls everything back", async () => {
    const { h } = await setup();
    h.directory.claims.set("taken.acme.com", "t_other");
    const sha = await push(h, {
      api: app("api", { domains: ["https://api.acme.com", "https://taken.acme.com"] }),
    });
    const rev = latest(h);
    expect(rev.status).toBe("failed");
    expect(rev.error).toContain("taken.acme.com");
    expect(h.directory.claims.has("api.acme.com")).toBe(false);
    expect(h.directory.claims.get("taken.acme.com")).toBe("t_other");
    expect(h.server("srv_a").queue).toHaveLength(0);
    expect(h.server("srv_a").released).toEqual(["api-production"]);
    expect(h.cloudflare.ingress.size).toBe(0);
    expect(h.github.lastStatus(sha)?.state).toBe("failure");
    expect(h.db.journal.domains()).toEqual([]);
  });

  test("Cloudflare failure releases claims", async () => {
    const { h } = await setup();
    h.cloudflare.failIngress = true;
    await push(h, { api: app("api", { domains: ["https://api.acme.com"] }) });
    expect(latest(h).status).toBe("failed");
    expect(h.directory.claims.size).toBe(0);
    expect(h.server("srv_a").queue).toHaveLength(0);
  });

  test("an app and its database must share a server", async () => {
    const { h } = await setup();
    await push(h, {
      db: postgres("db", { server: "db-1" }),
      api: app("api", { env: { DATABASE_URL: ref("resource.db.internal_url") } }),
    });
    const rev = latest(h);
    expect(rev.status).toBe("failed");
    expect(rev.error).toContain("different servers");
    expect(h.server("srv_a").queue).toHaveLength(0);
    expect(h.server("srv_b").queue).toHaveLength(0);
  });

  test("unknown server name fails the revision", async () => {
    const { h } = await setup();
    await push(h, { api: app("api", { server: "nope" }) });
    expect(latest(h).error).toContain('no server named "nope"');
  });

  test("domains without Cloudflare fail clearly", async () => {
    const { h } = await setup({ cloudflare: false });
    await push(h, { api: app("api", { domains: ["https://api.acme.com"] }) });
    expect(latest(h).error).toContain("Cloudflare is not configured");
  });

  test("the database password is generated once and reused", async () => {
    const { h } = await setup();
    await push(h, { db: postgres("db") });
    await finishAll(h);
    await push(h, { db: postgres("db", { limits: { memoryMb: 1024 } }) });
    const deploys = h.server("srv_a").byTag("deploy");
    expect(deploys).toHaveLength(1);
    const first = JSON.stringify(h.storage.db.query("SELECT value FROM generated").all());
    expect(first).not.toContain("password-32");
    await finishAll(h);
    expect(h.storage.db.query("SELECT key FROM generated").all()).toEqual([{ key: "__password" }]);
  });
});

describe("services", () => {
  test("template catalog is fetched, cached, and used", async () => {
    const { h } = await setup();
    const compose = JSON.stringify({
      services: { plausible: { image: "plausible:2", port: 8000 } },
    });
    h.setCatalog({ plausible: { compose: btoa(compose), port: "8000" } });
    await push(h, {
      stats: {
        type: "service",
        key: "stats",
        template: "plausible",
        services: { plausible: { domains: ["https://stats.acme.com"] } },
        env: {},
        memory: { defaultMb: 256, perService: {} },
      },
    });
    expect(latest(h).status).toBe("applying");
    const deploy = h.server("srv_a").byTag("deploy")[0]!;
    if (deploy.command._tag !== "deploy") throw new Error();
    expect(deploy.command.group.kind).toBe("service");
    expect(h.cloudflare.ingress.get("tun-a")?.[0]?.hostname).toBe("stats.acme.com");
    expect(h.db.templates.entry("plausible")).toBeDefined();

    // Cached: a fetch failure within 24h is not even attempted; older than 24h falls back.
    h.setCatalog(null);
    h.clock.now += 25 * 60 * 60 * 1000;
    await finishAll(h);
    const fetches = h.fetched.filter((u) => u.includes("service-templates")).length;
    await push(h, {
      stats: {
        type: "service",
        key: "stats",
        template: "plausible",
        services: { plausible: { domains: ["https://stats.acme.com"] } },
        env: {},
        memory: { defaultMb: 512, perService: {} },
      },
    });
    expect(h.fetched.filter((u) => u.includes("service-templates")).length).toBe(fetches + 1);
    expect(latest(h).status).toBe("applying");
    expect(h.fetched[0]).toBe("https://cdn.coollabs.io/coolify/service-templates-latest.json");
  });

  test("Compose variables without a default hold the plan as missing variables", async () => {
    const { h, link } = await setup();
    const compose = JSON.stringify({
      services: { web: { image: "web:1", port: 80 } },
      required: ["ADMIN_EMAIL"],
    });
    const service = {
      type: "service" as const,
      key: "site",
      compose,
      services: { web: { domains: ["https://site.acme.com", "https://site.acme.com/api"] } },
      env: { ADMIN_EMAIL: required },
      memory: { defaultMb: 256, perService: {} },
    };
    await push(h, { site: service });
    expect(latest(h).status).toBe("awaiting_approval");
    expect(latest(h).error).toContain("site.ADMIN_EMAIL");
    await h.run(
      team.setVariable({
        scope: "resource",
        linkId: link.id,
        environment: "production",
        resourceKey: "site",
        key: "ADMIN_EMAIL",
        value: "ops@acme.com",
      }),
    );
    expect(latest(h).status).toBe("applying");
    // Two routes on one host: one claim, one CNAME, two ingress rules.
    expect([...h.directory.claims.keys()]).toEqual(["site.acme.com"]);
    expect(h.cloudflare.ingress.get("tun-a")?.map((r) => r.path ?? "")).toEqual(["", "/api"]);
    expect(h.db.journal.domains().map((d) => `${d.hostname}${d.path}`)).toEqual([
      "site.acme.com",
      "site.acme.com/api",
    ]);
    const status = await h.run(team.status);
    expect(status.resources).toHaveLength(0);
    await finishAll(h);
    expect((await h.run(team.status)).resources[0]!.domains).toEqual(["site.acme.com"]);
  });

  test("the template slug is passed to analyzeCompose and compileService", async () => {
    const slugs: Array<string | undefined> = [];
    const { h } = await setup({
      templates: {
        ...fakeTemplates,
        analyzeCompose: (yaml, port, options) => {
          slugs.push(options?.slug);
          return fakeTemplates.analyzeCompose(yaml, port, options);
        },
        compileService: (input) => {
          slugs.push(input.slug);
          return fakeTemplates.compileService(input);
        },
      },
    });
    const compose = JSON.stringify({ services: { authentik: { image: "a:1", port: 9000 } } });
    h.setCatalog({ authentik: { compose: btoa(compose), port: "9000" } });
    await push(h, {
      auth: {
        type: "service",
        key: "auth",
        template: "authentik",
        services: {},
        env: {},
        memory: { defaultMb: 256, perService: {} },
      },
    });
    expect(latest(h).status).toBe("applying");
    // Plan (missing check), apply analysis, compile.
    expect(slugs).toEqual(["authentik", "authentik", "authentik"]);
  });

  test("unsupported compose fails the plan", async () => {
    const { h } = await setup();
    await push(h, {
      bad: {
        type: "service",
        key: "bad",
        compose: JSON.stringify({ services: { x: { image: "x", socket: true } } }),
        services: {},
        env: {},
        memory: { defaultMb: 256, perService: {} },
      },
    });
    expect(latest(h).error).toContain("container socket");
  });
});

describe("pull requests", () => {
  test("plan only, one comment per PR with a table and no values", async () => {
    const { h } = await setup();
    await push(h, { api: app("api") });
    await finishAll(h);
    const before = h.db.revisions.list(100).length;
    const head = "c".repeat(40);
    h.github.putFile(
      REPO,
      head,
      "coolify.json",
      configFile({
        api: app("api", {
          env: {
            NODE_ENV: {
              kind: "value",
              value: "super-secret-value",
              buildtime: false,
              runtime: true,
              containers: [],
            },
            KEY: required,
          },
        }),
      }),
    );
    const event = {
      installationId: 7,
      repository: REPO,
      number: 12,
      headSha: head,
      baseBranch: "main",
      action: "opened" as const,
    };
    await h.run(onPullRequest(event));
    await h.run(onPullRequest({ ...event, action: "synchronize" }));
    expect(h.github.comments.size).toBe(1);
    const body = [...h.github.comments.values()][0]!;
    expect(body).toContain("| Resource | Action | Destructive | Fields |");
    expect(body).toContain("| `api` | update | no | `env` |");
    expect(body).toContain("`api.KEY`");
    expect(body).not.toContain("super-secret-value");
    expect(h.db.revisions.list(100).length).toBe(before);
    expect(h.server("srv_a").queue).toHaveLength(0);
  });
});

describe("servers", () => {
  test("addServer creates the tunnel and returns the install command", async () => {
    const { h } = await setup();
    const result = await h.run(servers.addServer("worker-1"));
    expect(result.serverId).toMatch(/^srv_/);
    expect(result.installCommand).toBe(
      `curl -fsSL https://releases.test/install.sh | sudo sh -s -- --url https://clify.test --token enroll-${result.serverId}-1`,
    );
    expect(h.server(result.serverId).initialized).toBe(true);
    expect(h.cloudflare.tunnels).toEqual([`clify-${result.serverId}`]);

    await h.run(servers.onServerOnline(result.serverId));
    expect(h.server(result.serverId).queue[0]!.command).toEqual({
      _tag: "tunnel",
      token: "token-tun-1",
    });

    await h.run(servers.removeServer(result.serverId));
    expect(h.directory.revoked).toEqual([result.serverId]);
    expect(h.cloudflare.deletedTunnels).toEqual(["tun-1"]);
    expect(h.server(result.serverId).destroyed).toBe(true);
  });

  test("addServer without Cloudflare fails clearly", async () => {
    const { h } = await setup({ cloudflare: false });
    expect(h.run(servers.addServer("worker-1"))).rejects.toThrow("Cloudflare is not configured");
  });

  test("removeServer refuses while resources run on it", async () => {
    const { h } = await setup();
    await push(h, { db: postgres("db", { server: "db-1" }) });
    await finishAll(h);
    expect(h.run(servers.removeServer("srv_b"))).rejects.toThrow("still runs db");
  });

  test("commandLog waits for the commandLog result", async () => {
    const { h } = await setup();
    const s = h.server("srv_a");
    const origEnqueue = s.enqueue;
    s.enqueue = async (request) => {
      const result = await origEnqueue(request);
      s.records.set(result.commandId, {
        id: result.commandId,
        tag: "commandLog",
        state: "succeeded",
        tail: ["line 1", "line 2"],
        createdAt: 0,
      });
      return result;
    };
    expect(await h.run(servers.commandLog("srv_a", "cmd-9"))).toEqual(["line 1", "line 2"]);
    expect(s.queue[0]!.command).toEqual({ _tag: "commandLog", commandId: "cmd-9", tail: 2000 });
  });
});

describe("settings", () => {
  test("secrets are encrypted and settings expose no values", async () => {
    const { h } = await setup();
    await h.run(settings.setAlertWebhook("https://discord.com/api/webhooks/1/secret-token"));
    await h.run(
      settings.setS3Storage({
        name: "r2",
        endpoint: "https://r2.example.com",
        region: "auto",
        bucket: "backups",
        accessKeyId: "AKIA",
        secretAccessKey: "s3-secret",
        pathStyle: true,
      }),
    );
    const s = await h.run(settings.settings);
    expect(s).toEqual({
      cloudflare: { configured: true, accountId: ACCOUNT },
      s3Storages: [{ name: "r2", bucket: "backups", endpoint: "https://r2.example.com" }],
      alertWebhookConfigured: true,
    });
    const dump = JSON.stringify([
      h.storage.db.query("SELECT * FROM kv").all(),
      h.storage.db.query("SELECT * FROM s3_storages").all(),
    ]);
    for (const secret of ["secret-token", "s3-secret", "cf-secret-token"]) {
      expect(dump).not.toContain(secret);
    }
    expect(h.run(settings.setAlertWebhook("http://insecure"))).rejects.toThrow("https");
  });

  test("failure alerts reach the webhook without secret values", async () => {
    const { h, link } = await setup();
    await h.run(settings.setAlertWebhook("https://hooks.example.com/x"));
    await h.run(team.setVariable({ scope: "team", key: "TOKEN", value: "very-secret" }));
    await push(h, { api: app("api", { env: { TOKEN: ref("team.TOKEN") } }) });
    await finishAll(h, false);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toContain("[Acme] Deploy of production");
    expect(h.alerts[0]).not.toContain("very-secret");
    expect(link.id).toBeDefined();
  });

  test("backup public key must be an age recipient", async () => {
    const { h } = await setup();
    expect(h.run(settings.setBackupPublicKey("age1notvalid"))).rejects.toThrow("age");
    const valid = "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p";
    await h.run(settings.setBackupPublicKey(valid));
    expect((await h.run(settings.settings)).backupPublicKey).toBe(valid);
    // One flipped character breaks the checksum.
    expect(h.run(settings.setBackupPublicKey(`${valid.slice(0, -1)}q`))).rejects.toThrow("age");
  });
});

describe("links", () => {
  test("linkRepo checks the installation belongs to the team", async () => {
    const { h } = await setup();
    const input = {
      repository: "https://github.com/Acme/Web",
      installationId: 9,
      path: "",
      defaultServerId: "srv_a",
    };
    expect(h.run(team.linkRepo(input))).rejects.toThrow("not linked to the team");
    h.directory.installations.set(9, "t_1");
    const link = await h.run(team.linkRepo(input));
    expect(link).toMatchObject({ repository: "acme/web", path: "coolify.json" });
    expect((await h.run(team.listLinks)).map((l) => l.id)).toContain(link.id);
    await h.run(team.unlinkRepo(link.id));
    expect((await h.run(team.listLinks)).map((l) => l.id)).not.toContain(link.id);
  });
});
