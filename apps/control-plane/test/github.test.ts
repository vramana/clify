import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, createPublicKey, verify } from "node:crypto";
import { Effect } from "effect";
import { fromBase64Url } from "../src/lib/crypto.ts";
import {
  importAppKey,
  makeGithub,
  normalizeRepository,
  signAppJwt,
  tarballUrl,
} from "../src/lib/github.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const decodeJson = (part: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(part)));

describe("App JWT", () => {
  test("signs RS256 with a PKCS#1 key wrapped into PKCS#8", async () => {
    expect(pkcs1Pem).toContain("BEGIN RSA PRIVATE KEY");
    const key = await importAppKey(pkcs1Pem);
    const jwt = await signAppJwt(1234, key, 1_700_000_000);
    const [header, payload, signature] = jwt.split(".") as [string, string, string];
    expect(decodeJson(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decodeJson(payload)).toEqual({ iat: 1_699_999_940, exp: 1_700_000_540, iss: "1234" });
    const ok = verify(
      "RSA-SHA256",
      new TextEncoder().encode(`${header}.${payload}`),
      createPublicKey(publicKey.export({ type: "spki", format: "pem" })),
      fromBase64Url(signature),
    );
    expect(ok).toBe(true);
  });

  test("accepts PKCS#8 PEM too and rejects garbage", async () => {
    await importAppKey(pkcs8Pem);
    expect(importAppKey("not a key")).rejects.toThrow();
  });
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const client = (handler: (url: string, init: RequestInit) => Response) => {
  const calls: Array<{ url: string; method: string; body?: unknown; auth: string }> = [];
  let now = 1_700_000_000_000;
  const github = makeGithub({
    fetch: async (url, init = {}) => {
      const headers = init.headers as Record<string, string>;
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.authorization ?? "",
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      return handler(url, init);
    },
    credentials: async () => ({
      appId: 1,
      slug: "clify",
      privateKeyPem: pkcs1Pem,
      webhookSecret: "x",
    }),
    now: () => now,
  });
  return { github, calls, advance: (ms: number) => (now += ms) };
};

const tokenResponse = (expiresAt: number) =>
  json(201, { token: "ghs_abc", expires_at: new Date(expiresAt).toISOString() });

describe("GitHub client", () => {
  test("installation tokens are repository and permission scoped, and cached", async () => {
    const { github, calls, advance } = client(() => tokenResponse(1_700_003_600_000));
    const request = { repositories: ["Acme/API"], permissions: { contents: "read" as const } };
    const token = await Effect.runPromise(github.installationToken(42, request));
    expect(token.token).toBe("ghs_abc");
    expect(calls[0]).toMatchObject({
      url: "https://api.github.com/app/installations/42/access_tokens",
      method: "POST",
      body: { repositories: ["api"], permissions: { contents: "read" } },
    });
    expect(calls[0]!.auth).toMatch(/^Bearer ey/);
    await Effect.runPromise(github.installationToken(42, request));
    expect(calls).toHaveLength(1);
    advance(56 * 60 * 1000); // within 5 minutes of expiry
    await Effect.runPromise(github.installationToken(42, request));
    expect(calls).toHaveLength(2);
  });

  test("file contents are decoded; 404 is null", async () => {
    const { github } = client((url) => {
      if (url.includes("access_tokens")) return tokenResponse(1_800_000_000_000);
      if (url.includes("missing.json")) return json(404, { message: "Not Found" });
      return json(200, { type: "file", encoding: "base64", content: btoa('{"version":1}') });
    });
    expect(await Effect.runPromise(github.fileAt(1, "acme/api", "coolify.json", "abc"))).toBe(
      '{"version":1}',
    );
    expect(await Effect.runPromise(github.fileAt(1, "acme/api", "missing.json", "abc"))).toBeNull();
  });

  test("unexpected responses fail with GithubError", async () => {
    const { github } = client((url) =>
      url.includes("access_tokens") ? tokenResponse(1_800_000_000_000) : json(200, { nope: 1 }),
    );
    const result = await Effect.runPromise(Effect.result(github.defaultBranch(1, "acme/api")));
    expect(result._tag).toBe("Failure");
  });

  test("commit status", async () => {
    const { github, calls } = client((url) =>
      url.includes("access_tokens") ? tokenResponse(1_800_000_000_000) : json(201, {}),
    );
    await Effect.runPromise(
      github.setCommitStatus(1, "acme/api", "abc", {
        state: "pending",
        description: "Applying",
        targetUrl: "https://clify.test/approvals#rev_1",
        context: "clify/production",
      }),
    );
    expect(calls[0]!.body).toMatchObject({ permissions: { statuses: "write" } });
    expect(calls[1]).toMatchObject({
      url: "https://api.github.com/repos/acme/api/statuses/abc",
      method: "POST",
      auth: "token ghs_abc",
      body: {
        state: "pending",
        target_url: "https://clify.test/approvals#rev_1",
        context: "clify/production",
      },
    });
  });

  test("PR comment: created once, then updated by marker", async () => {
    const comments: Array<{ id: number; body: string }> = [{ id: 1, body: "unrelated" }];
    const { github, calls } = client((url, init) => {
      if (url.includes("access_tokens")) return tokenResponse(1_800_000_000_000);
      if (init.method === "GET") return json(200, comments);
      const body = JSON.parse(String(init.body)).body as string;
      if (init.method === "POST") comments.push({ id: 2, body });
      else comments[1] = { id: 2, body };
      return json(200, { id: 2 });
    });
    await Effect.runPromise(github.upsertPullRequestComment(1, "acme/api", 5, "<!-- m -->", "one"));
    await Effect.runPromise(github.upsertPullRequestComment(1, "acme/api", 5, "<!-- m -->", "two"));
    const writes = calls.filter((c) => c.method !== "GET" && !c.url.includes("access_tokens"));
    expect(writes.map((c) => [c.method, c.url])).toEqual([
      ["POST", "https://api.github.com/repos/acme/api/issues/5/comments"],
      ["PATCH", "https://api.github.com/repos/acme/api/issues/comments/2"],
    ]);
    expect(comments[1]!.body).toBe("<!-- m -->\ntwo");
  });

  test("helpers", () => {
    expect(normalizeRepository("https://github.com/Acme/API.git")).toBe("acme/api");
    expect(tarballUrl("acme/api", "abc")).toBe("https://api.github.com/repos/acme/api/tarball/abc");
  });
});
