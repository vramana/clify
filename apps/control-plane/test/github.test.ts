import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { appJwt, appManifest, manifestFormHtml, pemToPkcs8 } from "../src/github/app.ts";
import { parseWebhook, verifyWebhookSignature } from "../src/github/webhook.ts";
import { hmacSha256Hex } from "../src/lib/crypto.ts";
import { PUBLIC_URL, makeTestDirectory, setupOwner } from "./directory-fixtures.ts";
import { fakeFetch, makeGithubKey, verifyJwt } from "./github-fixtures.ts";

// Trimmed copies of real deliveries: GitHub sends many more fields, which decoding ignores.
const pushPayload = {
  ref: "refs/heads/main",
  before: "6113728f27ae82c7b1a177c8d03f9e96e0adf246",
  after: "0000000000000000000000000000000000000001",
  created: false,
  deleted: false,
  forced: false,
  compare: "https://github.com/acme/api/compare/6113728f27ae...000000000001",
  commits: [{ id: "0000000000000000000000000000000000000001", message: "Fix", distinct: true }],
  head_commit: { id: "0000000000000000000000000000000000000001" },
  repository: {
    id: 1296269,
    name: "api",
    full_name: "acme/api",
    private: true,
    owner: { login: "acme", id: 1, type: "Organization" },
    default_branch: "main",
  },
  pusher: { name: "ada", email: "ada@example.com" },
  sender: { login: "ada", id: 2 },
  installation: { id: 42, node_id: "MDIzOkludGVncmF0aW9uSW5zdGFsbGF0aW9uNDI=" },
};

const pullRequestPayload = (overrides: { action?: string; headRepo?: string | null } = {}) => ({
  action: overrides.action ?? "opened",
  number: 7,
  pull_request: {
    id: 1,
    number: 7,
    state: "open",
    title: "Add healthcheck",
    head: {
      label: "acme:feature",
      ref: "feature",
      sha: "abc123",
      repo:
        overrides.headRepo === null
          ? null
          : { full_name: overrides.headRepo ?? "acme/api", name: "api" },
    },
    base: { label: "acme:main", ref: "main", sha: "def456", repo: { full_name: "acme/api" } },
  },
  repository: { id: 1296269, full_name: "acme/api", name: "api" },
  sender: { login: "ada" },
  installation: { id: 42 },
});

const installationPayload = (action: string) => ({
  action,
  installation: {
    id: 42,
    account: { login: "acme", id: 1, type: "Organization" },
    repository_selection: "selected",
    app_id: 9,
    app_slug: "clify-abcd",
  },
  repositories: [{ id: 1, name: "api", full_name: "acme/api", private: true }],
  sender: { login: "ada" },
});

describe("webhook signature", () => {
  test("accepts the GitHub HMAC and rejects anything else", async () => {
    const body = JSON.stringify(pushPayload);
    const good = `sha256=${await hmacSha256Hex("s3cret", body)}`;
    expect(await verifyWebhookSignature("s3cret", body, good)).toBe(true);
    expect(
      await verifyWebhookSignature("s3cret", body, good.toUpperCase().replace("SHA256", "sha256")),
    ).toBe(true);
    expect(await verifyWebhookSignature("other", body, good)).toBe(false);
    expect(await verifyWebhookSignature("s3cret", `${body} `, good)).toBe(false);
    expect(await verifyWebhookSignature("s3cret", body, good.replace("sha256=", "sha1="))).toBe(
      false,
    );
    expect(await verifyWebhookSignature("s3cret", body, null)).toBe(false);
  });
});

describe("webhook parsing", () => {
  const parse = (event: string, payload: unknown) => {
    const result = parseWebhook(event, payload);
    if (Result.isFailure(result)) throw new Error(result.failure);
    return result.success;
  };

  test("branch push", () => {
    expect(parse("push", pushPayload)).toEqual({
      kind: "push",
      event: {
        installationId: 42,
        repository: "acme/api",
        branch: "main",
        after: pushPayload.after,
        before: pushPayload.before,
        deleted: false,
      },
    });
    expect(parse("push", { ...pushPayload, ref: "refs/heads/feature/x" })).toMatchObject({
      event: { branch: "feature/x" },
    });
  });

  test("tag pushes, deleted branches and pushes without an installation are ignored", () => {
    expect(parse("push", { ...pushPayload, ref: "refs/tags/v1" }).kind).toBe("ignored");
    expect(parse("push", { ...pushPayload, deleted: true }).kind).toBe("ignored");
    const { installation: _, ...noInstallation } = pushPayload;
    expect(parse("push", noInstallation).kind).toBe("ignored");
  });

  test("malformed payloads fail", () => {
    expect(Result.isFailure(parseWebhook("push", { ref: 1 }))).toBe(true);
    expect(Result.isFailure(parseWebhook("pull_request", {}))).toBe(true);
    expect(Result.isFailure(parseWebhook("installation", { action: "created" }))).toBe(true);
  });

  test("same-repository pull requests", () => {
    expect(parse("pull_request", pullRequestPayload())).toEqual({
      kind: "pull_request",
      event: {
        installationId: 42,
        repository: "acme/api",
        number: 7,
        headSha: "abc123",
        baseBranch: "main",
        action: "opened",
      },
    });
    for (const action of ["synchronize", "reopened"]) {
      expect(parse("pull_request", pullRequestPayload({ action })).kind).toBe("pull_request");
    }
    expect(parse("pull_request", pullRequestPayload({ action: "closed" })).kind).toBe("ignored");
    expect(parse("pull_request", pullRequestPayload({ headRepo: "mallory/api" })).kind).toBe(
      "ignored",
    );
    expect(parse("pull_request", pullRequestPayload({ headRepo: null })).kind).toBe("ignored");
  });

  test("installations", () => {
    expect(parse("installation", installationPayload("created"))).toEqual({
      kind: "installation",
      action: "upsert",
      installationId: 42,
      account: "acme",
    });
    expect(parse("installation", installationPayload("deleted"))).toMatchObject({
      action: "delete",
    });
    expect(parse("installation", installationPayload("suspend")).kind).toBe("ignored");
    expect(parse("installation_repositories", installationPayload("added"))).toMatchObject({
      action: "upsert",
    });
  });

  test("unknown events are ignored", () => {
    expect(parse("ping", { zen: "Keep it logically awesome." }).kind).toBe("ignored");
  });
});

describe("GitHub App", () => {
  test("manifest", () => {
    expect(appManifest(PUBLIC_URL, "clify-1")).toEqual({
      name: "clify-1",
      url: PUBLIC_URL,
      hook_attributes: { url: `${PUBLIC_URL}/webhooks/github`, active: true },
      redirect_url: `${PUBLIC_URL}/github/callback`,
      setup_url: `${PUBLIC_URL}/github/installed`,
      setup_on_update: true,
      public: false,
      default_permissions: {
        contents: "read",
        statuses: "write",
        pull_requests: "write",
        metadata: "read",
      },
      default_events: ["push", "pull_request"],
    });
    const html = manifestFormHtml(PUBLIC_URL, "clify-1", "st<ate");
    expect(html).toContain('action="https://github.com/settings/apps/new?state=st%3Cate"');
    expect(html).toContain("&quot;setup_on_update&quot;:true");
    expect(html).not.toContain('"setup_on_update"');
  });

  test("PKCS#1 keys are wrapped into PKCS#8 and sign a verifiable App JWT", async () => {
    const key = await makeGithubKey();
    expect(pemToPkcs8(key.pkcs1Pem)).toEqual(pemToPkcs8(key.pkcs8Pem));
    const now = Date.UTC(2026, 10, 28);
    const jwt = await Effect.runPromise(appJwt(123, key.pkcs1Pem, now));
    const { header, payload } = await verifyJwt(jwt, key.publicKey);
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 480, iss: "123" });
    expect(() => pemToPkcs8("nope")).toThrow();
  });
});

describe("Directory GitHub flows", () => {
  const setup = async () => {
    const key = await makeGithubKey();
    const github = fakeFetch({
      "POST https://api.github.com/app-manifests/the-code/conversions": () =>
        Response.json(
          {
            id: 9,
            slug: "clify-abcd",
            pem: key.pkcs1Pem,
            webhook_secret: "hook-secret",
            client_id: "Iv1.x",
            client_secret: "y",
            owner: { login: "acme" },
          },
          { status: 201 },
        ),
      "GET https://api.github.com/app/installations/42": () =>
        Response.json({ id: 42, account: { login: "acme" } }),
      "PATCH https://api.github.com/app/hook/config": () => Response.json({ content_type: "json" }),
    });
    const ctx = makeTestDirectory({ fetch: github.fetch });
    const owner = await setupOwner(ctx.directory);
    return { ...ctx, owner, github, key };
  };

  const stateOf = (html: string) =>
    decodeURIComponent(/state=([^"&]+)/.exec(html)![1]!.replaceAll("&amp;", "&"));

  test("manifest setup, callback, install and webhook verification", async () => {
    const { directory, owner, github, storage, key } = await setup();
    expect(await directory.githubAppStatus()).toEqual({ configured: false });

    const page = await directory.githubSetup({ userId: owner.userId, teamId: owner.teamId });
    if (!page.ok) throw new Error(page.error);
    const state = stateOf(page.html);

    expect(
      await directory.githubCallback({ userId: "u_other", code: "the-code", state }),
    ).toMatchObject({ ok: false, status: 400 });
    // The failed attempt burned the state.
    expect(
      await directory.githubCallback({ userId: owner.userId, code: "the-code", state }),
    ).toMatchObject({ ok: false, status: 400 });

    const page2 = await directory.githubSetup({ userId: owner.userId, teamId: owner.teamId });
    if (!page2.ok) throw new Error(page2.error);
    expect(
      await directory.githubCallback({
        userId: owner.userId,
        code: "the-code",
        state: stateOf(page2.html),
      }),
    ).toEqual({ ok: true });

    expect(await directory.githubAppStatus()).toEqual({
      configured: true,
      slug: "clify-abcd",
      appId: 9,
      installUrl: `${PUBLIC_URL}/github/install`,
    });
    expect(await directory.githubApp()).toEqual({
      appId: 9,
      slug: "clify-abcd",
      privateKeyPem: key.pkcs1Pem,
      webhookSecret: "hook-secret",
    });
    const raw = JSON.stringify(storage.sql.exec("SELECT * FROM github_app").toArray());
    expect(raw).not.toContain("hook-secret");
    expect(raw).not.toContain("PRIVATE KEY");
    expect(
      await directory.githubSetup({ userId: owner.userId, teamId: owner.teamId }),
    ).toMatchObject({ ok: false, status: 409 });

    const body = '{"zen":"hi"}';
    const signature = `sha256=${await hmacSha256Hex("hook-secret", body)}`;
    expect(await directory.verifyGithubWebhook(body, signature)).toBe(true);
    expect(await directory.verifyGithubWebhook(body, "sha256=00")).toBe(false);

    const start = await directory.githubInstallStart({
      userId: owner.userId,
      teamId: owner.teamId,
    });
    if (!start.ok) throw new Error(start.error);
    expect(start.redirect).toStartWith(
      "https://github.com/apps/clify-abcd/installations/new?state=",
    );
    const installState = decodeURIComponent(start.redirect.split("state=")[1]!);
    expect(
      await directory.githubInstalled({
        userId: owner.userId,
        installationId: 42,
        state: installState,
      }),
    ).toEqual({ ok: true });
    const jwtCall = github.calls.find((c) => c.url.endsWith("/app/installations/42"))!;
    const jwt = jwtCall.headers.get("Authorization")!.replace("Bearer ", "");
    expect((await verifyJwt(jwt, key.publicKey)).payload.iss).toBe("9");

    expect(await directory.teamForInstallation(42)).toBe(owner.teamId);
    expect(await directory.listInstallations(owner.teamId)).toEqual([
      { installationId: 42, account: "acme" },
    ]);
    expect(
      await directory.githubInstalled({
        userId: owner.userId,
        installationId: 42,
        state: installState,
      }),
    ).toMatchObject({ ok: false, status: 400 });
  });

  test("webhooks are rejected before the App exists", async () => {
    const { directory } = makeTestDirectory();
    expect(await directory.verifyGithubWebhook("{}", "sha256=00")).toBe(false);
  });

  test("installations: webhook records, link conflicts, removal", async () => {
    const { directory } = makeTestDirectory();
    await directory.recordInstallation(7, "acme");
    expect(await directory.teamForInstallation(7)).toBeNull();
    await directory.linkInstallation("team_a", 7);
    expect(await directory.teamForInstallation(7)).toBe("team_a");
    expect(await directory.listInstallations("team_a")).toEqual([
      { installationId: 7, account: "acme" },
    ]);
    await expect(directory.linkInstallation("team_b", 7)).rejects.toThrow("another team");
    await directory.recordInstallation(7, "acme-renamed");
    expect(await directory.listInstallations("team_a")).toEqual([
      { installationId: 7, account: "acme-renamed" },
    ]);
    await directory.removeInstallation(7);
    expect(await directory.teamForInstallation(7)).toBeNull();
  });

  test("rotating the webhook secret updates GitHub, then the stored secret", async () => {
    const { directory, owner, github, key } = await setup();
    const page = await directory.githubSetup({ userId: owner.userId, teamId: owner.teamId });
    if (!page.ok) throw new Error(page.error);
    await directory.githubCallback({
      userId: owner.userId,
      code: "the-code",
      state: stateOf(page.html),
    });

    await directory.rotateGithubWebhookSecret();
    const patch = github.calls.find((c) => c.method === "PATCH")!;
    const { secret } = JSON.parse(patch.body!) as { secret: string };
    expect(secret.length).toBeGreaterThan(30);
    await verifyJwt(patch.headers.get("Authorization")!.replace("Bearer ", ""), key.publicKey);
    expect((await directory.githubApp())?.webhookSecret).toBe(secret);

    const newKey = await makeGithubKey();
    await directory.setGithubPrivateKey(newKey.pkcs1Pem);
    expect((await directory.githubApp())?.privateKeyPem).toBe(newKey.pkcs1Pem);
    await expect(directory.setGithubPrivateKey("garbage")).rejects.toThrow();
  });

  test("rotation fails cleanly when GitHub refuses", async () => {
    const key = await makeGithubKey();
    const github = fakeFetch({
      "POST https://api.github.com/app-manifests/c/conversions": () =>
        Response.json(
          { id: 1, slug: "s", pem: key.pkcs8Pem, webhook_secret: "old" },
          { status: 201 },
        ),
    });
    const { directory } = makeTestDirectory({ fetch: github.fetch });
    const owner = await setupOwner(directory);
    const page = await directory.githubSetup({ userId: owner.userId, teamId: owner.teamId });
    if (!page.ok) throw new Error(page.error);
    await directory.githubCallback({ userId: owner.userId, code: "c", state: stateOf(page.html) });
    await expect(directory.rotateGithubWebhookSecret()).rejects.toThrow("HTTP 404");
    expect((await directory.githubApp())?.webhookSecret).toBe("old");
  });
});
