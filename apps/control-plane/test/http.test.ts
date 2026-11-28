import { describe, expect, test } from "bun:test";
import { hmacSha256Hex } from "../src/lib/crypto.ts";
import { PUBLIC_URL, SETUP_TOKEN, newAuthenticator, setupOwner } from "./directory-fixtures.ts";
import { fakeFetch, makeGithubKey } from "./github-fixtures.ts";
import { makeRouter, postJson, sessionFrom } from "./http-fixtures.ts";

const cookie = (sessionToken: string, teamId?: string) => ({
  Cookie: `clify_session=${sessionToken}${teamId ? `; clify_team=${teamId}` : ""}`,
});

describe("routing", () => {
  test("healthz, agent delegation and UI fallback", async () => {
    const router = makeRouter();
    const health = await router.fetch("/healthz");
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");

    expect(await (await router.fetch("/agent/connect")).text()).toBe("agent");
    expect(router.agentCalls).toEqual(["/agent/connect"]);

    expect(await (await router.fetch("/servers")).text()).toBe("ui");
    expect(router.uiCalls).toEqual([
      { path: "/servers", context: { principal: null, recentlyVerified: false } },
    ]);
  });

  test("the UI gets the principal of a valid session cookie", async () => {
    const router = makeRouter();
    const owner = await setupOwner(router.directory);
    await router.fetch("/", { headers: cookie(owner.sessionToken) });
    await router.fetch("/", { headers: cookie("expired-or-forged") });
    expect(router.uiCalls.map((c) => c.context)).toEqual([
      {
        principal: { kind: "user", userId: owner.userId, teamId: owner.teamId, role: "owner" },
        userName: "Ada",
        recentlyVerified: false,
      },
      { principal: null, recentlyVerified: false },
    ]);
  });
});

describe("CSRF", () => {
  test("cookie-authenticated writes need Origin = PUBLIC_URL", async () => {
    const router = makeRouter();
    const owner = await setupOwner(router.directory);
    const post = (origin?: string) =>
      router.fetch("/members/invite", {
        method: "POST",
        headers: { ...cookie(owner.sessionToken), ...(origin ? { Origin: origin } : {}) },
      });
    expect((await post()).status).toBe(403);
    expect((await post("https://evil.example")).status).toBe(403);
    expect((await post(`${PUBLIC_URL}.evil.example`)).status).toBe(403);
    expect(router.uiCalls).toEqual([]);
    expect((await post(PUBLIC_URL)).status).toBe(200);
    expect(router.uiCalls).toHaveLength(1);
  });

  test("GETs and cookie-less form posts outside /auth pass through", async () => {
    const router = makeRouter();
    const owner = await setupOwner(router.directory);
    expect((await router.fetch("/", { headers: cookie(owner.sessionToken) })).status).toBe(200);
    expect((await router.fetch("/anything", { method: "POST" })).status).toBe(200);
  });

  test("every /auth POST needs the Origin, signed in or not", async () => {
    const router = makeRouter();
    const response = await router.fetch("/auth/login/options", { method: "POST", body: "{}" });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "bad origin" });
    expect((await router.fetch("/auth/login/options", postJson({}))).status).toBe(200);
  });

  test("webhooks and the API are not cookie-authenticated, so no Origin is needed", async () => {
    const router = makeRouter();
    const owner = await setupOwner(router.directory);
    const webhook = await router.fetch("/webhooks/github", {
      method: "POST",
      headers: cookie(owner.sessionToken),
      body: "{}",
    });
    expect(webhook.status).toBe(401);
    const api = await router.fetch("/api/v1/status", {
      method: "POST",
      headers: cookie(owner.sessionToken),
    });
    expect(api.status).toBe(401);
  });
});

describe("/auth", () => {
  test("setup, sign out, sign in, recover and re-authenticate over HTTP", async () => {
    const router = makeRouter();
    const auth = await newAuthenticator();

    const options = await router.fetch(
      "/auth/register/options",
      postJson({ name: "Ada", setupToken: SETUP_TOKEN }),
    );
    expect(options.status).toBe(200);
    const { challengeId, publicKey } = (await options.json()) as {
      challengeId: string;
      publicKey: { challenge: string };
    };
    const verify = await router.fetch(
      "/auth/register/verify",
      postJson({ challengeId, credential: await auth.register(publicKey.challenge) }),
    );
    expect(verify.status).toBe(200);
    const registered = (await verify.json()) as { ok: boolean; recoveryCodes: string[] };
    expect(registered.ok).toBe(true);
    expect(registered.recoveryCodes).toHaveLength(10);
    const setCookie = verify.headers.get("Set-Cookie")!;
    expect(setCookie).toContain("HttpOnly; Secure; SameSite=Lax; Max-Age=2592000");
    const session = sessionFrom(verify)!;

    const logout = await router.fetch("/auth/logout", postJson({}, cookie(session)));
    expect(await logout.json()).toEqual({ ok: true });
    expect(logout.headers.get("Set-Cookie")).toContain("clify_session=; ");
    expect(await router.directory.resolveSession({ sessionToken: session })).toBeNull();

    const login = (await (await router.fetch("/auth/login/options", postJson({}))).json()) as {
      challengeId: string;
      publicKey: { challenge: string; rpId: string; allowCredentials: unknown[] };
    };
    expect(login.publicKey).toMatchObject({
      rpId: "clify.example.com",
      allowCredentials: [],
      userVerification: "preferred",
      timeout: 300000,
    });
    const loggedIn = await router.fetch(
      "/auth/login/verify",
      postJson({
        challengeId: login.challengeId,
        credential: await auth.assert(login.publicKey.challenge),
      }),
    );
    expect(await loggedIn.json()).toEqual({ ok: true });
    const session2 = sessionFrom(loggedIn)!;

    const recovered = await router.fetch(
      "/auth/recover",
      postJson({ code: registered.recoveryCodes[0] }),
    );
    expect(await recovered.json()).toEqual({ ok: true });
    expect(sessionFrom(recovered)).toBeDefined();
    expect(
      (await router.fetch("/auth/recover", postJson({ code: registered.recoveryCodes[0] }))).status,
    ).toBe(401);

    expect((await router.fetch("/auth/reauth/options", postJson({}))).status).toBe(401);
    const reauth = (await (
      await router.fetch("/auth/reauth/options", postJson({}, cookie(session2)))
    ).json()) as { challengeId: string; publicKey: { challenge: string } };
    const reauthed = await router.fetch(
      "/auth/reauth/verify",
      postJson(
        {
          challengeId: reauth.challengeId,
          credential: await auth.assert(reauth.publicKey.challenge),
        },
        cookie(session2),
      ),
    );
    expect(await reauthed.json()).toEqual({ ok: true });
    await router.fetch("/", { headers: cookie(session2) });
    expect(router.uiCalls.at(-1)?.context.recentlyVerified).toBe(true);
  });

  test("adding a passkey while signed in returns no recovery codes", async () => {
    const router = makeRouter();
    const owner = await setupOwner(router.directory);
    const second = await newAuthenticator();
    const options = (await (
      await router.fetch("/auth/register/options", postJson({}, cookie(owner.sessionToken)))
    ).json()) as { challengeId: string; publicKey: { challenge: string } };
    const verify = await router.fetch(
      "/auth/register/verify",
      postJson(
        {
          challengeId: options.challengeId,
          credential: await second.register(options.publicKey.challenge),
        },
        cookie(owner.sessionToken),
      ),
    );
    expect(await verify.json()).toEqual({ ok: true });
    expect(verify.headers.get("Set-Cookie")).toBeNull();
  });

  test("bad bodies, methods and paths", async () => {
    const router = makeRouter();
    const badJson = await router.fetch("/auth/register/verify", {
      ...postJson({}),
      body: "{not json",
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: "request body is not valid JSON" });
    expect(
      (await router.fetch("/auth/register/verify", postJson({ challengeId: "x" }))).status,
    ).toBe(400);
    expect((await router.fetch("/auth/register/options", postJson({ name: "" }))).status).toBe(400);
    expect((await router.fetch("/auth/login/options")).status).toBe(405);
    expect((await router.fetch("/auth/nope", postJson({}))).status).toBe(404);
    const unknown = await router.fetch(
      "/auth/register/options",
      postJson({ name: "Eve", inviteToken: "made-up" }),
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "invite expired or unknown" });
  });
});

describe("/webhooks/github", () => {
  const configured = async () => {
    const key = await makeGithubKey();
    const github = fakeFetch({
      "POST https://api.github.com/app-manifests/code/conversions": () =>
        Response.json(
          { id: 9, slug: "clify-x", pem: key.pkcs1Pem, webhook_secret: "whsec" },
          { status: 201 },
        ),
    });
    const router = makeRouter({ fetch: github.fetch });
    const owner = await setupOwner(router.directory);
    const page = await router.fetch("/github/setup", { headers: cookie(owner.sessionToken) });
    const html = await page.text();
    const state = decodeURIComponent(/state=([^"]+)"/.exec(html)![1]!);
    const callback = await router.fetch(
      `/github/callback?code=code&state=${encodeURIComponent(state)}`,
      { headers: cookie(owner.sessionToken) },
    );
    expect(callback.status).toBe(303);
    expect(callback.headers.get("Location")).toBe("/github");
    await router.directory.linkInstallation(owner.teamId, 42);
    const deliver = async (event: string, payload: unknown, secret = "whsec") => {
      const body = JSON.stringify(payload);
      return router.fetch("/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": event,
          "X-Hub-Signature-256": `sha256=${await hmacSha256Hex(secret, body)}`,
        },
        body,
      });
    };
    return { router, owner, deliver };
  };

  const push = (ref = "refs/heads/main") => ({
    ref,
    before: "a",
    after: "b",
    deleted: false,
    repository: { full_name: "acme/api" },
    installation: { id: 42 },
  });

  test("a branch push reaches the linked team after a 202", async () => {
    const { router, owner, deliver } = await configured();
    const response = await deliver("push", push());
    expect(response.status).toBe(202);
    await router.settle();
    expect(router.team.calls).toEqual([
      {
        teamId: owner.teamId,
        method: "onPush",
        args: [
          {
            installationId: 42,
            repository: "acme/api",
            branch: "main",
            after: "b",
            before: "a",
            deleted: false,
          },
        ],
      },
    ]);
  });

  test("bad signatures, tags, unknown events and bad payloads", async () => {
    const { router, deliver } = await configured();
    expect((await deliver("push", push(), "wrong")).status).toBe(401);
    expect((await deliver("push", push("refs/tags/v1"))).status).toBe(204);
    expect((await deliver("ping", { zen: "x" })).status).toBe(204);
    expect((await deliver("push", { ref: 1 })).status).toBe(400);
    expect((await router.fetch("/webhooks/github")).status).toBe(405);
    await router.settle();
    expect(router.team.calls).toEqual([]);
  });

  test("pull requests and installation events", async () => {
    const { router, owner, deliver } = await configured();
    const pr = {
      action: "synchronize",
      number: 3,
      repository: { full_name: "acme/api" },
      installation: { id: 42 },
      pull_request: {
        head: { sha: "h", repo: { full_name: "acme/api" } },
        base: { ref: "main", repo: { full_name: "acme/api" } },
      },
    };
    expect((await deliver("pull_request", pr)).status).toBe(202);
    await router.settle();
    expect(router.team.calls.map((c) => c.method)).toEqual(["onPullRequest"]);

    const installation = (action: string, id = 43) => ({
      action,
      installation: { id, account: { login: "acme" } },
    });
    expect((await deliver("installation", installation("created"))).status).toBe(204);
    await router.directory.linkInstallation(owner.teamId, 43);
    expect(await router.directory.listInstallations(owner.teamId)).toContainEqual({
      installationId: 43,
      account: "acme",
    });
    expect((await deliver("installation", installation("deleted"))).status).toBe(204);
    expect(await router.directory.teamForInstallation(43)).toBeNull();
  });

  test("pushes for unlinked installations are dropped", async () => {
    const { router, deliver } = await configured();
    expect((await deliver("push", { ...push(), installation: { id: 999 } })).status).toBe(202);
    await router.settle();
    expect(router.team.calls).toEqual([]);
  });
});

describe("/github flows", () => {
  test("need a signed-in owner", async () => {
    const router = makeRouter();
    const owner = await setupOwner(router.directory);
    const signedOut = await router.fetch("/github/setup");
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("Location")).toBe("/");

    const invite = await router.directory.createInvite(owner.teamId, "member");
    const auth = await newAuthenticator();
    const options = (await (
      await router.fetch(
        "/auth/register/options",
        postJson({ name: "Bob", inviteToken: invite.url.split("/invite/")[1] }),
      )
    ).json()) as { challengeId: string; publicKey: { challenge: string } };
    const member = sessionFrom(
      await router.fetch(
        "/auth/register/verify",
        postJson({
          challengeId: options.challengeId,
          credential: await auth.register(options.publicKey.challenge),
        }),
      ),
    )!;
    expect((await router.fetch("/github/setup", { headers: cookie(member) })).status).toBe(403);
    expect((await router.fetch("/github/install", { headers: cookie(member) })).status).toBe(403);

    const page = await router.fetch("/github/setup", { headers: cookie(owner.sessionToken) });
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Type")).toContain("text/html");
    expect(await page.text()).toContain("https://github.com/settings/apps/new?state=");
  });

  test("installed without a state (an update on github.com) just goes back to /github", async () => {
    const router = makeRouter();
    const owner = await setupOwner(router.directory);
    const response = await router.fetch("/github/installed?installation_id=5&setup_action=update", {
      headers: cookie(owner.sessionToken),
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/github");
    expect(await router.directory.teamForInstallation(5)).toBeNull();
  });

  test("callback with a forged state fails", async () => {
    const router = makeRouter();
    const owner = await setupOwner(router.directory);
    const response = await router.fetch("/github/callback?code=x&state=forged", {
      headers: cookie(owner.sessionToken),
    });
    expect(response.status).toBe(400);
  });

  test("/github itself is a UI page", async () => {
    const router = makeRouter();
    await router.fetch("/github");
    expect(router.uiCalls.map((c) => c.path)).toEqual(["/github"]);
  });
});
