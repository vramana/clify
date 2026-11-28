/**
 * GitHub App: manifest flow, App JWT (RS256) and the few REST calls the Directory makes.
 * `fetch` is injected so tests never hit the network.
 */
import { Effect, Result, Schema } from "effect";
import { type Bytes, toBase64Url } from "../lib/crypto.ts";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class GithubError extends Schema.TaggedError<GithubError>()("GithubError", {
  message: Schema.String,
}) {}

const API = "https://api.github.com";
const headers = (extra: Record<string, string> = {}) => ({
  Accept: "application/vnd.github+json",
  "User-Agent": "clify",
  "X-GitHub-Api-Version": "2022-11-28",
  ...extra,
});

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export const appManifest = (publicUrl: string, name: string) => ({
  name,
  url: publicUrl,
  hook_attributes: { url: `${publicUrl}/webhooks/github`, active: true },
  redirect_url: `${publicUrl}/github/callback`,
  setup_url: `${publicUrl}/github/installed`,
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

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&#39;");

/** Page that POSTs the manifest to GitHub as soon as it loads. */
export const manifestFormHtml = (publicUrl: string, name: string, state: string): string => {
  const action = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
  const manifest = JSON.stringify(appManifest(publicUrl, name));
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Create GitHub App</title></head>
<body>
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="manifest" value="${escapeHtml(manifest)}">
<p>Redirecting to GitHub to create the App <strong>${escapeHtml(name)}</strong>…</p>
<noscript><button type="submit">Continue to GitHub</button></noscript>
</form>
<script>document.forms[0].submit()</script>
</body>
</html>`;
};

const Conversion = Schema.Struct({
  id: Schema.Int,
  slug: Schema.String,
  pem: Schema.String,
  webhook_secret: Schema.NullOr(Schema.String),
});

export const exchangeManifestCode = Effect.fn("exchangeManifestCode")(function* (
  fetch: Fetch,
  code: string,
) {
  const response = yield* Effect.tryPromise({
    try: () =>
      fetch(`${API}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: "POST",
        headers: headers(),
      }),
    catch: () => new GithubError({ message: "GitHub is unreachable" }),
  });
  if (response.status !== 201 && response.status !== 200) {
    return yield* new GithubError({
      message: `manifest conversion failed with HTTP ${response.status}`,
    });
  }
  const body = yield* Effect.tryPromise({
    try: () => response.json(),
    catch: () => new GithubError({ message: "invalid JSON from GitHub" }),
  });
  const decoded = Schema.decodeUnknownResult(Conversion)(body);
  if (Result.isFailure(decoded)) {
    return yield* new GithubError({ message: "unexpected manifest conversion response" });
  }
  const { id, slug, pem, webhook_secret } = decoded.success;
  if (!webhook_secret) return yield* new GithubError({ message: "App has no webhook secret" });
  return { appId: id, slug, privateKeyPem: pem, webhookSecret: webhook_secret };
});

// ---------------------------------------------------------------------------
// App JWT
// ---------------------------------------------------------------------------

const derLength = (length: number): number[] => {
  if (length < 0x80) return [length];
  const out: number[] = [];
  for (let n = length; n > 0; n >>= 8) out.unshift(n & 0xff);
  return [0x80 | out.length, ...out];
};

const der = (tag: number, content: Uint8Array): Uint8Array => {
  const length = derLength(content.length);
  const out = new Uint8Array(1 + length.length + content.length);
  out[0] = tag;
  out.set(length, 1);
  out.set(content, 1 + length.length);
  return out;
};

const concat = (...parts: Uint8Array[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const RSA_ALGORITHM_IDENTIFIER = Uint8Array.of(
  0x30,
  0x0d,
  0x06,
  0x09,
  0x2a,
  0x86,
  0x48,
  0x86,
  0xf7,
  0x0d,
  0x01,
  0x01,
  0x01,
  0x05,
  0x00,
);

/** GitHub hands out PKCS#1 (`BEGIN RSA PRIVATE KEY`); WebCrypto only imports PKCS#8. */
export const pemToPkcs8 = (pem: string): Bytes => {
  const match = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/.exec(
    pem,
  );
  if (!match) throw new GithubError({ message: "not a PEM private key" });
  const body = match[2]!.replace(/\s+/g, "");
  const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  if (!match[1]) return bytes;
  return concat(
    der(0x30, concat(Uint8Array.of(0x02, 0x01, 0x00), RSA_ALGORITHM_IDENTIFIER, der(0x04, bytes))),
  );
};

export const importPrivateKey = (pem: string) =>
  Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey(
        "pkcs8",
        pemToPkcs8(pem),
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    catch: () => new GithubError({ message: "invalid GitHub App private key" }),
  });

const jsonB64 = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));

export const appJwt = Effect.fn("appJwt")(function* (
  appId: number,
  privateKeyPem: string,
  nowMs: number,
) {
  const key = yield* importPrivateKey(privateKeyPem);
  const iat = Math.floor(nowMs / 1000) - 60;
  const signingInput = `${jsonB64({ alg: "RS256", typ: "JWT" })}.${jsonB64({ iat, exp: iat + 540, iss: String(appId) })}`;
  const signature = yield* Effect.tryPromise({
    try: () => crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput)),
    catch: () => new GithubError({ message: "signing the App JWT failed" }),
  });
  return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
});

// ---------------------------------------------------------------------------
// REST calls
// ---------------------------------------------------------------------------

const call = Effect.fnUntraced(function* (
  fetch: Fetch,
  path: string,
  jwt: string,
  init: { method: string; body?: unknown },
) {
  const response = yield* Effect.tryPromise({
    try: () =>
      fetch(`${API}${path}`, {
        method: init.method,
        headers: headers({
          Authorization: `Bearer ${jwt}`,
          ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        }),
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    catch: () => new GithubError({ message: "GitHub is unreachable" }),
  });
  if (!response.ok) {
    return yield* new GithubError({
      message: `${init.method} ${path} failed with HTTP ${response.status}`,
    });
  }
  return yield* Effect.tryPromise({
    try: () => response.json() as Promise<unknown>,
    catch: () => new GithubError({ message: "invalid JSON from GitHub" }),
  });
});

export const updateHookSecret = (fetch: Fetch, jwt: string, secret: string) =>
  call(fetch, "/app/hook/config", jwt, {
    method: "PATCH",
    body: { content_type: "json", secret },
  }).pipe(Effect.asVoid);

const Installation = Schema.Struct({
  id: Schema.Int,
  account: Schema.Struct({ login: Schema.String }),
});

/** Confirms the installation belongs to this App and returns its account login. */
export const getInstallation = Effect.fn("getInstallation")(function* (
  fetch: Fetch,
  jwt: string,
  installationId: number,
) {
  const body = yield* call(fetch, `/app/installations/${installationId}`, jwt, { method: "GET" });
  const decoded = Schema.decodeUnknownResult(Installation)(body);
  if (Result.isFailure(decoded)) {
    return yield* new GithubError({ message: "unexpected installation response" });
  }
  return { installationId: decoded.success.id, account: decoded.success.account.login };
});
