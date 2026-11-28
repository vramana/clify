/// <reference types="@cloudflare/workers-types" />
import { describe, expect, test } from "bun:test";
import type {
  DirectoryRpc,
  Principal,
  RevisionSummary,
  TeamRpc,
  TeamStatus,
} from "../src/contracts.ts";
import type { Env } from "../src/env.ts";
import { escape, html, raw, safeHref } from "../src/ui/html.ts";
import { handleUi, type UiContext } from "../src/ui/index.ts";
import { safeNext } from "../src/ui/pages/auth.ts";

const EVIL = `<img src=x onerror="alert(1)">`;
const AGE_KEY = "age1" + "q".repeat(58);

type Call = { readonly method: string; readonly args: ReadonlyArray<unknown> };

/** Wraps an implementation so every call is recorded; unimplemented methods throw. */
const recorder = <T extends object>(impl: Partial<T>): { rpc: T; calls: Call[] } => {
  const calls: Call[] = [];
  const rpc = new Proxy(impl, {
    get: (target, prop: string) => {
      if (prop === "then") return undefined;
      const fn = (target as Record<string, unknown>)[prop];
      return async (...args: unknown[]) => {
        calls.push({ method: prop, args });
        if (typeof fn !== "function") throw new Error(`unexpected call ${prop}`);
        return fn(...args);
      };
    },
  }) as T;
  return { rpc, calls };
};

const server = {
  id: "srv_1",
  name: `web ${EVIL}`,
  online: true,
  lastSeenAt: Date.now() - 30_000,
  hostname: "web-1",
  agentVersion: "0.1.0",
  metrics: {
    cpuPercent: 5,
    load1: 0.2,
    memTotalMb: 4096,
    memAvailableMb: 1024,
    diskTotalMb: 81920,
    diskFreeMb: 40960,
  },
};

const link = {
  id: "lnk_1",
  repository: "acme/web",
  installationId: 42,
  path: "coolify.json",
  defaultServerId: "srv_1",
  createdAt: Date.now() - 86_400_000,
};

const revision: RevisionSummary = {
  id: "rev_1",
  linkId: "lnk_1",
  environment: "production",
  commitSha: "0123456789abcdef",
  status: "awaiting_approval",
  changes: [
    { resourceKey: "db", action: "remove", destructive: true, fields: [] },
    { resourceKey: `api${EVIL}`, action: "update", destructive: false, fields: ["image"] },
  ],
  createdAt: Date.now() - 60_000,
};

const status: TeamStatus = {
  servers: [server],
  resources: [
    {
      linkId: "lnk_1",
      environment: "production",
      resourceKey: `api${EVIL}`,
      type: "application",
      serverId: "srv_1",
      groupId: "g1",
      domains: ["api.example.com"],
      lastDeploy: { commandId: "cmd_1", commitSha: "abcdef0123", ok: true, finishedAt: Date.now() },
      health: "running",
      missingVariables: ["DATABASE_URL"],
    },
  ],
  pendingApprovals: 1,
  recentRevisions: [revision],
};

const teamImpl = (): Partial<TeamRpc> => ({
  status: async () => status,
  settings: async () => ({
    cloudflare: { configured: true, accountId: "0123456789abcdef0123456789abcdef" },
    s3Storages: [{ name: "offsite", bucket: "backups", endpoint: "https://s3.example.com" }],
    alertWebhookConfigured: false,
    backupPublicKey: AGE_KEY,
  }),
  listLinks: async () => [link],
  linkRepo: async (input) => ({ ...link, ...input, id: "lnk_2", createdAt: 0 }),
  unlinkRepo: async () => {},
  replan: async () => {},
  listRevisions: async () => [revision],
  approve: async () => {},
  reject: async () => {},
  listVariables: async () => [
    { scope: "team", key: "SENTRY_DSN", isSet: true, required: false },
    {
      scope: "resource",
      linkId: "lnk_1",
      environment: "production",
      resourceKey: "api",
      key: "DATABASE_URL",
      isSet: false,
      required: true,
    },
  ],
  setVariable: async () => {},
  listServers: async () => [server],
  addServer: async () => ({
    serverId: "srv_2",
    installCommand: "curl -fsSL https://clify.test/install.sh | sh -s -- TOKEN123",
    expiresAt: Date.now() + 3_600_000,
  }),
  reenrollServer: async () => ({
    installCommand: "curl -fsSL https://clify.test/install.sh | sh -s -- TOKEN456",
    expiresAt: Date.now() + 3_600_000,
  }),
  removeServer: async () => {},
  setCloudflare: async () => {},
  setS3Storage: async () => {},
  deleteS3Storage: async () => {},
  setAlertWebhook: async () => {},
  setBackupPublicKey: async () => {},
  commandLog: async () => ["step 1", `built ${EVIL}`],
});

const directoryImpl = (): Partial<DirectoryRpc> => ({
  teamsOfUser: async () => [
    { teamId: "team_1", name: "Acme", role: "owner" },
    { teamId: "team_2", name: "Side", role: "member" },
  ],
  listMembers: async () => [
    { userId: "usr_1", name: "Ada", role: "owner", createdAt: 0 },
    { userId: "usr_2", name: `Bob ${EVIL}`, role: "member", createdAt: 0 },
  ],
  createInvite: async () => ({ url: "https://clify.test/invite/abcdefghijklmnop", expiresAt: 1 }),
  removeMember: async () => {},
  listApiTokens: async () => [
    { id: "tok_1", name: "ci", scopes: ["read", "deploy"], createdAt: 0, lastUsedAt: 1 },
  ],
  createApiToken: async () => ({ id: "tok_2", token: "clify_secret_token_value" }),
  revokeApiToken: async () => {},
  githubAppStatus: async () => ({
    configured: true,
    slug: "clify-acme",
    appId: 7,
    installUrl: "https://github.com/apps/clify-acme/installations/new",
  }),
  listInstallations: async () => [{ installationId: 42, account: "acme" }],
  setGithubPrivateKey: async () => {},
  rotateGithubWebhookSecret: async () => {},
});

const setup = (opts: { team?: Partial<TeamRpc>; directory?: Partial<DirectoryRpc> } = {}) => {
  const team = recorder<TeamRpc>({ ...teamImpl(), ...opts.team });
  const directory = recorder<DirectoryRpc>({ ...directoryImpl(), ...opts.directory });
  const env = {
    DIRECTORY: { idFromName: (n: string) => n, get: () => directory.rpc },
    TEAM: { idFromName: (n: string) => n, get: () => team.rpc },
    SERVER: { idFromName: (n: string) => n, get: () => ({}) },
    PUBLIC_URL: "https://clify.test",
    MASTER_KEY: "",
    SETUP_TOKEN: "setup",
    RELEASES_URL: "https://releases.test",
  } as unknown as Env;
  return { env, team, directory };
};

const owner: Principal = { kind: "user", userId: "usr_1", teamId: "team_1", role: "owner" };
const member: Principal = { kind: "user", userId: "usr_2", teamId: "team_1", role: "member" };

const ctx = (principal: Principal | null, recentlyVerified = false): UiContext => ({
  principal,
  userName: "Ada",
  recentlyVerified,
});

const get = (path: string) => new Request(`https://clify.test${path}`);
const post = (path: string, form: Record<string, string | string[]> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form))
    for (const item of Array.isArray(v) ? v : [v]) body.append(k, item);
  return new Request(`https://clify.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
};

const callsOf = (calls: Call[], method: string) => calls.filter((c) => c.method === method);

describe("html", () => {
  test("escapes interpolated strings and keeps raw fragments", () => {
    const title = `"x" & 'y'`;
    const parts = [EVIL, raw("<b>ok</b>"), ["a", 1, null, false]];
    expect(html`<p title="${title}">${parts}</p>`.value).toBe(
      `<p title="&quot;x&quot; &amp; &#39;y&#39;">&lt;img src=x onerror=&quot;alert(1)&quot;&gt;<b>ok</b>a1</p>`,
    );
    expect(escape("<&>")).toBe("&lt;&amp;&gt;");
  });

  test("nested templates are not escaped twice", () => {
    expect(html`<div>${html`<i>${"<"}</i>`}</div>`.value).toBe("<div><i>&lt;</i></div>");
  });

  test("only http(s) links reach an href", () => {
    expect(safeHref("javascript:alert(1)")).toBe("#");
    expect(safeHref("https://github.com")).toBe("https://github.com");
  });

  test("next redirects stay on this site", () => {
    expect(safeNext("//evil.example")).toBe("/");
    expect(safeNext("/\\evil.example")).toBe("/");
    expect(safeNext("https://evil.example")).toBe("/");
    expect(safeNext("/servers?x=1")).toBe("/servers?x=1");
    expect(safeNext(null)).toBe("/");
  });
});

describe("signed out", () => {
  test("pages that need a session redirect to /login with next", async () => {
    const { env } = setup();
    const res = await handleUi(get("/servers"), env, ctx(null));
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/login?next=%2Fservers");
    expect((await handleUi(get("/"), env, ctx(null))).headers.get("Location")).toBe("/login");
  });

  test("API token principals are treated as signed out", async () => {
    const { env } = setup();
    const token: Principal = { kind: "token", tokenId: "t", teamId: "team_1", scopes: ["read"] };
    const res = await handleUi(get("/"), env, ctx(token));
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/login");
    expect((await handleUi(get("/login"), env, ctx(token))).status).toBe(200);
  });

  test("login, setup and invite pages render with the auth script", async () => {
    const { env } = setup();
    const login = await handleUi(get("/login?next=/links"), env, ctx(null));
    const body = await login.text();
    expect(login.status).toBe(200);
    expect(body).toContain("Sign in with passkey");
    expect(body).toContain("Use a recovery code");
    expect(body).toContain('data-next="/links"');
    expect(body).toContain('credentials: "same-origin"');

    const setupBody = await (await handleUi(get("/setup"), env, ctx(null))).text();
    expect(setupBody).toContain('name="setupToken"');

    const invite = await (await handleUi(get("/invite/abcdefghijklmnop"), env, ctx(null))).text();
    expect(invite).toContain('name="inviteToken" value="abcdefghijklmnop"');
    expect((await handleUi(get("/invite/x"), env, ctx(null))).status).toBe(404);
  });

  test("setup is closed without SETUP_TOKEN", async () => {
    const { env } = setup();
    const closed = { ...env, SETUP_TOKEN: undefined } as unknown as Env;
    expect((await handleUi(get("/setup"), closed, ctx(null))).status).toBe(404);
  });

  test("signed-in users skip the login page", async () => {
    const { env } = setup();
    const res = await handleUi(get("/login?next=/links"), env, ctx(owner));
    expect(res.headers.get("Location")).toBe("/links");
  });

  test("posts without a session go to /login", async () => {
    const { env, team } = setup();
    const res = await handleUi(post("/servers", { name: "x" }), env, ctx(null));
    expect(res.headers.get("Location")).toBe("/login");
    expect(team.calls).toHaveLength(0);
  });
});

describe("pages", () => {
  const pages = [
    "/",
    "/servers",
    "/links",
    "/variables",
    "/approvals",
    "/settings",
    "/members",
    "/tokens",
    "/github",
    "/deploys/srv_1/cmd_1",
  ];
  for (const path of pages) {
    test(`${path} renders for an owner and escapes data`, async () => {
      const { env } = setup();
      const res = await handleUi(get(path), env, ctx(owner));
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(body).not.toContain(EVIL);
      expect(body).toContain("Sign out");
    });
  }

  test("CSP nonce matches the inline script and style", async () => {
    const { env } = setup();
    const res = await handleUi(get("/"), env, ctx(owner));
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    const body = await res.text();
    expect(nonce).toBeDefined();
    expect(body).toContain(`<script nonce="${nonce}">`);
    expect(body).toContain(`<style nonce="${nonce}">`);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("status shows resources, metrics, deploy log link and pending approvals", async () => {
    const { env } = setup();
    const body = await (await handleUi(get("/"), env, ctx(owner))).text();
    expect(body).toContain("api.example.com");
    expect(body).toContain("3.0 GB / 4.0 GB (75%)");
    expect(body).toContain('href="/deploys/srv_1/cmd_1"');
    expect(body).toContain("DATABASE_URL");
    expect(body).toContain("1 plan is");
  });

  test("team switcher appears when the user has several teams", async () => {
    const { env } = setup();
    const body = await (await handleUi(get("/"), env, ctx(owner))).text();
    expect(body).toContain('action="/team"');
    expect(body).toContain("Side");
  });

  test("deploy log of another team's server is 404", async () => {
    const { env, team } = setup();
    const res = await handleUi(get("/deploys/srv_9/cmd_1"), env, ctx(owner));
    expect(res.status).toBe(404);
    expect(callsOf(team.calls, "commandLog")).toHaveLength(0);
  });

  test("deploy log is monospace output", async () => {
    const { env } = setup();
    const body = await (await handleUi(get("/deploys/srv_1/cmd_1"), env, ctx(owner))).text();
    expect(body).toContain('<pre class="log"');
    expect(body).toContain("built &lt;img");
  });

  test("variables highlight required ones that are missing", async () => {
    const { env } = setup();
    const body = await (await handleUi(get("/variables"), env, ctx(owner))).text();
    expect(body).toContain('class="missing"');
    expect(body).toContain("1 required variable has");
    expect(body).toContain('type="password"');
  });

  test("settings never render secrets", async () => {
    const { env } = setup();
    const body = await (await handleUi(get("/settings"), env, ctx(owner))).text();
    expect(body).toContain("0123456789abcdef0123456789abcdef");
    expect(body).toContain(AGE_KEY);
    expect(body).not.toMatch(/name="apiToken"[^>]*value="[^"]+"/);
  });

  test("github page links to setup when no App is configured", async () => {
    const { env } = setup({ directory: { githubAppStatus: async () => ({ configured: false }) } });
    const body = await (await handleUi(get("/github"), env, ctx(owner))).text();
    expect(body).toContain('href="/github/setup"');
  });

  test("unknown paths are 404", async () => {
    const { env } = setup();
    expect((await handleUi(get("/nope"), env, ctx(owner))).status).toBe(404);
    expect((await handleUi(get("/nope"), env, ctx(null))).status).toBe(404);
  });

  test("known flash keys show their message; others are ignored", async () => {
    const { env } = setup();
    const ok = await (await handleUi(get("/servers?flash=server-removed"), env, ctx(owner))).text();
    expect(ok).toContain("Server removed.");
    const evil = await (
      await handleUi(get(`/servers?flash=${encodeURIComponent(EVIL)}`), env, ctx(owner))
    ).text();
    expect(evil).not.toContain("flash ok");
  });

  test("RPC failures render an error page", async () => {
    const { env } = setup({
      team: {
        status: async () => {
          throw new Error(`TeamDO down ${EVIL}`);
        },
      },
    });
    const res = await handleUi(get("/"), env, ctx(owner));
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toContain("TeamDO down");
    expect(body).not.toContain(EVIL);
  });
});

describe("permissions", () => {
  test("members can't open owner pages", async () => {
    const { env } = setup();
    for (const path of ["/members", "/tokens", "/github"]) {
      const res = await handleUi(get(path), env, ctx(member));
      expect(res.status).toBe(403);
    }
  });

  test("members see read-only pages without owner forms", async () => {
    const { env } = setup();
    const servers = await (await handleUi(get("/servers"), env, ctx(member))).text();
    expect(servers).not.toContain("Add server");
    const nav = await (await handleUi(get("/"), env, ctx(member))).text();
    expect(nav).not.toContain('href="/tokens"');
    const links = await (await handleUi(get("/links"), env, ctx(member))).text();
    expect(links).not.toContain("Link repository");
  });

  test("members can't post owner actions", async () => {
    const { env, team, directory } = setup();
    const posts: Array<[string, Record<string, string>]> = [
      ["/servers", { name: "x" }],
      ["/servers/srv_1/remove", {}],
      ["/links", {}],
      ["/settings/backup-key", { publicKey: AGE_KEY }],
      ["/tokens", { name: "x" }],
      ["/members/invite", { role: "owner" }],
      ["/github/rotate-secret", {}],
    ];
    for (const [path, form] of posts) {
      const res = await handleUi(post(path, form), env, ctx(member));
      expect(res.status).toBe(403);
    }
    expect(team.calls).toHaveLength(0);
    expect(directory.calls.filter((c) => c.method !== "teamsOfUser")).toHaveLength(0);
  });

  test("members can set variables", async () => {
    const { env, team } = setup();
    const res = await handleUi(
      post("/variables", { scope: "team", key: "API_KEY", value: "s3cret" }),
      env,
      ctx(member),
    );
    expect(res.status).toBe(303);
    expect(callsOf(team.calls, "setVariable")[0]?.args[0]).toEqual({
      scope: "team",
      key: "API_KEY",
      value: "s3cret",
    });
  });
});

describe("forms", () => {
  test("add server shows the install command once", async () => {
    const { env, team } = setup();
    const res = await handleUi(post("/servers", { name: "  web-2 " }), env, ctx(owner));
    expect(res.status).toBe(200);
    expect(callsOf(team.calls, "addServer")[0]?.args).toEqual(["web-2"]);
    const body = await res.text();
    expect(body).toContain("TOKEN123");
    expect(body).toContain('data-copy="install-command"');
  });

  test("add server without a name shows the error next to the field", async () => {
    const { env, team } = setup();
    const res = await handleUi(post("/servers", { name: "  " }), env, ctx(owner));
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("Enter a name for the server");
    expect(callsOf(team.calls, "addServer")).toHaveLength(0);
  });

  test("re-enroll shows a new command; remove redirects", async () => {
    const { env, team } = setup();
    const re = await handleUi(post("/servers/srv_1/reenroll"), env, ctx(owner));
    expect(await re.text()).toContain("TOKEN456");
    const rm = await handleUi(post("/servers/srv_1/remove"), env, ctx(owner));
    expect(rm.status).toBe(303);
    expect(rm.headers.get("Location")).toBe("/servers?flash=server-removed");
    expect(callsOf(team.calls, "removeServer")[0]?.args).toEqual(["srv_1"]);
  });

  test("link repository decodes the form and redirects", async () => {
    const { env, team } = setup();
    const res = await handleUi(
      post("/links", {
        installationId: "42",
        repository: "acme/api",
        path: "deploy/coolify.json",
        defaultServerId: "srv_1",
      }),
      env,
      ctx(owner),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/links?flash=link-added");
    expect(callsOf(team.calls, "linkRepo")[0]?.args[0]).toEqual({
      installationId: 42,
      repository: "acme/api",
      path: "deploy/coolify.json",
      defaultServerId: "srv_1",
    });
  });

  test("link repository rejects a bad repository and path", async () => {
    const { env, team } = setup();
    const res = await handleUi(
      post("/links", {
        installationId: "42",
        repository: "not a repo",
        path: "../etc/passwd",
        defaultServerId: "srv_1",
      }),
      env,
      ctx(owner),
    );
    expect(res.status).toBe(422);
    const body = await res.text();
    expect(body).toContain("owner/name");
    expect(body).toContain("relative path");
    expect(body).toContain('value="not a repo"');
    expect(callsOf(team.calls, "linkRepo")).toHaveLength(0);
  });

  test("link errors from the TeamDO are shown on the form", async () => {
    const { env } = setup({
      team: {
        linkRepo: async () => {
          throw new Error("The App can't read acme/api. Install it on that repository.");
        },
      },
    });
    const res = await handleUi(
      post("/links", {
        installationId: "42",
        repository: "acme/api",
        path: "coolify.json",
        defaultServerId: "srv_1",
      }),
      env,
      ctx(owner),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("can&#39;t read acme/api");
  });

  test("unlink and plan again", async () => {
    const { env, team } = setup();
    await handleUi(post("/links/lnk_1/unlink"), env, ctx(owner));
    const re = await handleUi(post("/links/lnk_1/replan"), env, ctx(owner));
    expect(re.headers.get("Location")).toBe("/links?flash=replan-started");
    expect(callsOf(team.calls, "unlinkRepo")[0]?.args).toEqual(["lnk_1"]);
    expect(callsOf(team.calls, "replan")[0]?.args).toEqual(["lnk_1"]);
  });

  test("resource variables need a repository, environment and resource key", async () => {
    const { env, team } = setup();
    const res = await handleUi(
      post("/variables", { scope: "resource", linkId: "", key: "X", value: "v" }),
      env,
      ctx(owner),
    );
    expect(res.status).toBe(422);
    const body = await res.text();
    expect(body).toContain("Choose the repository");
    expect(body).toContain("Enter the resource key");
    expect(callsOf(team.calls, "setVariable")).toHaveLength(0);
  });

  test("variable values are not trimmed and never echoed back", async () => {
    const { env, team } = setup();
    const bad = await handleUi(
      post("/variables", { scope: "team", key: "1BAD", value: "hunter2" }),
      env,
      ctx(owner),
    );
    expect(bad.status).toBe(422);
    expect(await bad.text()).not.toContain("hunter2");

    await handleUi(
      post("/variables", {
        scope: "resource",
        linkId: "lnk_1",
        environment: "production",
        resourceKey: "api",
        key: "TOKEN",
        value: " padded ",
      }),
      env,
      ctx(owner),
    );
    expect(callsOf(team.calls, "setVariable")[0]?.args[0]).toEqual({
      scope: "resource",
      linkId: "lnk_1",
      environment: "production",
      resourceKey: "api",
      key: "TOKEN",
      value: " padded ",
    });
  });

  test("delete variable sends null", async () => {
    const { env, team } = setup();
    const res = await handleUi(
      post("/variables/delete", {
        scope: "environment",
        linkId: "lnk_1",
        environment: "prod",
        key: "K",
      }),
      env,
      ctx(owner),
    );
    expect(res.headers.get("Location")).toBe("/variables?flash=variable-deleted");
    expect(callsOf(team.calls, "setVariable")[0]?.args[0]).toEqual({
      scope: "environment",
      linkId: "lnk_1",
      environment: "prod",
      key: "K",
      value: null,
    });
  });

  test("settings forms validate and call the TeamDO", async () => {
    const { env, team } = setup();
    const badKey = await handleUi(
      post("/settings/backup-key", { publicKey: "age1nope" }),
      env,
      ctx(owner),
    );
    expect(badKey.status).toBe(422);
    expect(await badKey.text()).toContain("62 characters");

    const okKey = await handleUi(
      post("/settings/backup-key", { publicKey: AGE_KEY }),
      env,
      ctx(owner),
    );
    expect(okKey.headers.get("Location")).toBe("/settings?flash=backup-key-saved");
    expect(callsOf(team.calls, "setBackupPublicKey")[0]?.args).toEqual([AGE_KEY]);

    await handleUi(
      post("/settings/cloudflare", {
        apiToken: "cf-token",
        accountId: "0123456789abcdef0123456789abcdef",
      }),
      env,
      ctx(owner),
    );
    expect(callsOf(team.calls, "setCloudflare")[0]?.args[0]).toEqual({
      apiToken: "cf-token",
      accountId: "0123456789abcdef0123456789abcdef",
    });
    await handleUi(post("/settings/cloudflare/remove"), env, ctx(owner));
    expect(callsOf(team.calls, "setCloudflare")[1]?.args).toEqual([null]);

    await handleUi(
      post("/settings/s3", {
        name: "offsite",
        endpoint: "https://s3.example.com",
        region: "auto",
        bucket: "backups",
        accessKeyId: "AK",
        secretAccessKey: "SK",
        pathStyle: "on",
      }),
      env,
      ctx(owner),
    );
    expect(callsOf(team.calls, "setS3Storage")[0]?.args[0]).toEqual({
      name: "offsite",
      endpoint: "https://s3.example.com",
      region: "auto",
      bucket: "backups",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      pathStyle: true,
    });
    await handleUi(post("/settings/s3/delete", { name: "offsite" }), env, ctx(owner));
    expect(callsOf(team.calls, "deleteS3Storage")[0]?.args).toEqual(["offsite"]);

    const badHook = await handleUi(
      post("/settings/webhook", { url: "http://insecure.example" }),
      env,
      ctx(owner),
    );
    expect(badHook.status).toBe(422);
    await handleUi(
      post("/settings/webhook", { url: "https://hooks.example.com/x" }),
      env,
      ctx(owner),
    );
    expect(callsOf(team.calls, "setAlertWebhook")[0]?.args).toEqual([
      "https://hooks.example.com/x",
    ]);
  });

  test("create token decodes scopes and expiry and shows the token once", async () => {
    const { env, directory } = setup();
    const res = await handleUi(
      post("/tokens", { name: "ci", scopes: ["read", "deploy"], expiresInDays: "30" }),
      env,
      ctx(owner),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("clify_secret_token_value");
    expect(callsOf(directory.calls, "createApiToken")[0]?.args[0]).toEqual({
      teamId: "team_1",
      name: "ci",
      scopes: ["read", "deploy"],
      expiresInDays: 30,
    });

    const none = await handleUi(
      post("/tokens", { name: "ci", expiresInDays: "never" }),
      env,
      ctx(owner),
    );
    expect(none.status).toBe(422);
    expect(await none.text()).toContain("Choose at least one scope.");
  });

  test("revoke token, invite and remove member", async () => {
    const { env, directory } = setup();
    await handleUi(post("/tokens/tok_1/revoke"), env, ctx(owner));
    expect(callsOf(directory.calls, "revokeApiToken")[0]?.args).toEqual(["team_1", "tok_1"]);

    const invite = await handleUi(post("/members/invite", { role: "member" }), env, ctx(owner));
    expect(await invite.text()).toContain("https://clify.test/invite/abcdefghijklmnop");
    expect(callsOf(directory.calls, "createInvite")[0]?.args).toEqual(["team_1", "member"]);

    const rm = await handleUi(post("/members/usr_2/remove"), env, ctx(owner));
    expect(rm.headers.get("Location")).toBe("/members?flash=member-removed");
    const self = await handleUi(post("/members/usr_1/remove"), env, ctx(owner));
    expect(self.status).toBe(400);
    expect(callsOf(directory.calls, "removeMember")).toHaveLength(1);
  });

  test("github private key must be a PEM and is never echoed", async () => {
    const { env, directory } = setup();
    const bad = await handleUi(
      post("/github/private-key", { privateKeyPem: "secret-ish" }),
      env,
      ctx(owner),
    );
    expect(bad.status).toBe(422);
    expect(await bad.text()).not.toContain("secret-ish");
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK==\n-----END RSA PRIVATE KEY-----";
    const ok = await handleUi(
      post("/github/private-key", { privateKeyPem: pem + "\n" }),
      env,
      ctx(owner),
    );
    expect(ok.headers.get("Location")).toBe("/github?flash=github-key-saved");
    expect(callsOf(directory.calls, "setGithubPrivateKey")[0]?.args).toEqual([pem]);
    await handleUi(post("/github/rotate-secret"), env, ctx(owner));
    expect(callsOf(directory.calls, "rotateGithubWebhookSecret")).toHaveLength(1);
  });

  test("switch team sets the cookie only for the user's teams", async () => {
    const { env } = setup();
    const ok = await handleUi(post("/team", { teamId: "team_2" }), env, ctx(member));
    expect(ok.status).toBe(303);
    expect(ok.headers.get("Set-Cookie")).toContain("clify_team=team_2");
    const no = await handleUi(post("/team", { teamId: "team_9" }), env, ctx(member));
    expect(no.status).toBe(403);
    expect(no.headers.get("Set-Cookie")).toBeNull();
  });

  test("oversized bodies get 413", async () => {
    const { env } = setup();
    const res = await handleUi(post("/servers", { name: "x".repeat(70_000) }), env, ctx(owner));
    expect(res.status).toBe(413);
  });
});

describe("approvals", () => {
  test("without a recent passkey check the page offers the reauth ceremony", async () => {
    const { env } = setup();
    const body = await (await handleUi(get("/approvals"), env, ctx(member, false))).text();
    expect(body).toContain("Confirm with passkey");
    expect(body).toContain("data-reauth");
    expect(body).not.toContain('action="/approvals/rev_1/approve"');
    expect(body).toContain('action="/approvals/rev_1/reject"');
  });

  test("approving is refused without a recent passkey check", async () => {
    const { env, team } = setup();
    const res = await handleUi(post("/approvals/rev_1/approve"), env, ctx(owner, false));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Confirm with passkey");
    expect(callsOf(team.calls, "approve")).toHaveLength(0);
  });

  test("after a passkey check the plan can be approved, with or without deleting data", async () => {
    const { env, team } = setup();
    const body = await (await handleUi(get("/approvals"), env, ctx(member, true))).text();
    expect(body).toContain("Also delete data of removed resources");
    expect(body).toContain("Approve plan");

    const res = await handleUi(
      post("/approvals/rev_1/approve", { deleteData: "on" }),
      env,
      ctx(member, true),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/approvals?flash=plan-approved");
    await handleUi(post("/approvals/rev_1/approve"), env, ctx(member, true));
    expect(callsOf(team.calls, "approve").map((c) => c.args)).toEqual([
      ["rev_1", "usr_2", true],
      ["rev_1", "usr_2", false],
    ]);
  });

  test("reject calls the TeamDO", async () => {
    const { env, team } = setup();
    const res = await handleUi(post("/approvals/rev_1/reject"), env, ctx(member));
    expect(res.headers.get("Location")).toBe("/approvals?flash=plan-rejected");
    expect(callsOf(team.calls, "reject")[0]?.args).toEqual(["rev_1", "usr_2"]);
  });
});
