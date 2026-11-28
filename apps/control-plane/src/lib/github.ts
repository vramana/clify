/**
 * GitHub App client: App JWT, installation tokens, contents, commit statuses and PR comments.
 * Every response is decoded with Schema. Runs in workerd and in Bun (WebCrypto + fetch).
 */
import { Context, Effect, Layer, Schema } from "effect";
import type { GithubAppCredentials } from "../contracts.ts";
import { toBase64Url } from "./crypto.ts";

export class GithubError extends Schema.TaggedError<GithubError>()("GithubError", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Number),
}) {}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

const API = "https://api.github.com";
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Keys and JWT
// ---------------------------------------------------------------------------

const derLength = (length: number): number[] => {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return [0x80 | bytes.length, ...bytes];
};

const der = (tag: number, content: Uint8Array): Uint8Array => {
  const head = [tag, ...derLength(content.length)];
  const out = new Uint8Array(head.length + content.length);
  out.set(head);
  out.set(content, head.length);
  return out;
};

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

// AlgorithmIdentifier { rsaEncryption (1.2.840.113549.1.1.1), NULL }
const RSA_ALGORITHM = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]);

/** Wraps a PKCS#1 RSAPrivateKey (DER) into a PKCS#8 PrivateKeyInfo, which WebCrypto imports. */
export const pkcs1ToPkcs8 = (pkcs1: Uint8Array): Uint8Array<ArrayBuffer> => {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const wrapped = der(0x30, concat(version, RSA_ALGORITHM, der(0x04, pkcs1)));
  return Uint8Array.from(wrapped);
};

const pemBody = (pem: string, label: string): Uint8Array<ArrayBuffer> | null => {
  const match = pem.match(
    new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`, "m"),
  );
  if (!match?.[1]) return null;
  const binary = atob(match[1].replace(/\s+/g, ""));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};

/** Accepts GitHub's PKCS#1 PEM ("RSA PRIVATE KEY") or a PKCS#8 PEM ("PRIVATE KEY"). */
export const importAppKey = (pem: string): Promise<CryptoKey> => {
  const pkcs1 = pemBody(pem, "RSA PRIVATE KEY");
  const pkcs8 = pkcs1 ? pkcs1ToPkcs8(pkcs1) : pemBody(pem, "PRIVATE KEY");
  if (!pkcs8) return Promise.reject(new Error("GitHub App private key is not a PEM RSA key"));
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
};

const b64urlJson = (value: unknown): string => toBase64Url(encoder.encode(JSON.stringify(value)));

/** RS256 App JWT. `iat` is backdated 60 s for clock drift; GitHub allows at most 10 minutes. */
export const signAppJwt = async (
  appId: number,
  key: CryptoKey,
  nowSec: number,
): Promise<string> => {
  const header = b64urlJson({ alg: "RS256", typ: "JWT" });
  const payload = b64urlJson({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) });
  const input = `${header}.${payload}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(input)),
  );
  return `${input}.${toBase64Url(signature)}`;
};

// ---------------------------------------------------------------------------
// Response schemas
// ---------------------------------------------------------------------------

const InstallationToken = Schema.Struct({ token: Schema.String, expires_at: Schema.String });
const Contents = Schema.Struct({
  type: Schema.String,
  encoding: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String),
});
const Repo = Schema.Struct({ default_branch: Schema.String });
const Branch = Schema.Struct({ commit: Schema.Struct({ sha: Schema.String }) });
const Comment = Schema.Struct({
  id: Schema.Number,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const Comments = Schema.Array(Comment);

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export type Permission = "read" | "write";

export interface TokenRequest {
  /** "owner/name" repositories to scope the token to. */
  readonly repositories?: ReadonlyArray<string>;
  readonly permissions?: Readonly<Record<string, Permission>>;
}

export interface CommitStatus {
  readonly state: "pending" | "success" | "failure" | "error";
  readonly description: string;
  readonly targetUrl: string;
  readonly context: string;
}

export interface GithubApi {
  installationToken(
    installationId: number,
    request: TokenRequest,
  ): Effect.Effect<{ token: string; expiresAt: number }, GithubError>;
  /** File text at a ref, or null when the file does not exist. */
  fileAt(
    installationId: number,
    repository: string,
    path: string,
    ref: string,
  ): Effect.Effect<string | null, GithubError>;
  defaultBranch(installationId: number, repository: string): Effect.Effect<string, GithubError>;
  /** Head commit of a branch, or null when the branch does not exist. */
  branchHead(
    installationId: number,
    repository: string,
    branch: string,
  ): Effect.Effect<string | null, GithubError>;
  setCommitStatus(
    installationId: number,
    repository: string,
    sha: string,
    status: CommitStatus,
  ): Effect.Effect<void, GithubError>;
  /** Creates or updates the single comment that contains `marker`. */
  upsertPullRequestComment(
    installationId: number,
    repository: string,
    number: number,
    marker: string,
    body: string,
  ): Effect.Effect<void, GithubError>;
}

export class Github extends Context.Service<Github, GithubApi>()("clify/lib/github/Github") {}

/** Tarball of one commit. The agent downloads it with an installation token. */
export const tarballUrl = (repository: string, sha: string): string =>
  `${API}/repos/${repository}/tarball/${sha}`;

/** "https://github.com/acme/api(.git)" or "acme/api" -> "acme/api". */
export const normalizeRepository = (value: string): string =>
  value
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();

export interface GithubOptions {
  readonly fetch: FetchFn;
  readonly credentials: () => Promise<GithubAppCredentials | null>;
  readonly now: () => number;
}

const TOKEN_MARGIN_MS = 5 * 60 * 1000;

export const makeGithub = (options: GithubOptions): GithubApi => {
  const tokens = new Map<string, { token: string; expiresAt: number }>();
  let appKey: { pem: string; key: CryptoKey } | null = null;

  const fail = (message: string, status?: number) =>
    new GithubError(status === undefined ? { message } : { message, status });

  const appJwt = Effect.gen(function* () {
    const credentials = yield* Effect.tryPromise({
      try: () => options.credentials(),
      catch: () => fail("could not read GitHub App credentials"),
    });
    if (!credentials) return yield* fail("GitHub App is not configured");
    if (appKey?.pem !== credentials.privateKeyPem) {
      const key = yield* Effect.tryPromise({
        try: () => importAppKey(credentials.privateKeyPem),
        catch: (e) => fail(`invalid GitHub App private key: ${String(e)}`),
      });
      appKey = { pem: credentials.privateKeyPem, key };
    }
    const key = appKey.key;
    return yield* Effect.tryPromise({
      try: () => signAppJwt(credentials.appId, key, Math.floor(options.now() / 1000)),
      catch: (e) => fail(`could not sign GitHub App JWT: ${String(e)}`),
    });
  });

  const request = (
    method: string,
    url: string,
    authorization: string,
    body?: unknown,
  ): Effect.Effect<{ status: number; json: unknown }, GithubError> =>
    Effect.tryPromise({
      try: async () => {
        const response = await options.fetch(url.startsWith("http") ? url : `${API}${url}`, {
          method,
          headers: {
            accept: "application/vnd.github+json",
            authorization,
            "user-agent": "clify",
            "x-github-api-version": "2022-11-28",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        let json: unknown = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        return { status: response.status, json };
      },
      catch: (e) => fail(`GitHub request ${method} ${url} failed: ${String(e)}`),
    });

  const decode =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, what: string) =>
    (value: unknown) =>
      Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(() => fail(`unexpected GitHub response for ${what}`)),
      );

  const checked = (what: string, result: { status: number; json: unknown }) => {
    if (result.status >= 200 && result.status < 300) return Effect.succeed(result.json);
    const message =
      typeof result.json === "object" && result.json !== null && "message" in result.json
        ? String((result.json as { message: unknown }).message)
        : `HTTP ${result.status}`;
    return Effect.fail(fail(`GitHub ${what}: ${message}`, result.status));
  };

  const installationToken: GithubApi["installationToken"] = (installationId, req) =>
    Effect.gen(function* () {
      const repositories = [...(req.repositories ?? [])]
        .map((r) => normalizeRepository(r).split("/")[1] ?? "")
        .filter((r) => r !== "")
        .sort();
      const permissions = Object.entries(req.permissions ?? {}).sort(([a], [b]) =>
        a.localeCompare(b),
      );
      const cacheKey = JSON.stringify([installationId, repositories, permissions]);
      const cached = tokens.get(cacheKey);
      if (cached && cached.expiresAt - TOKEN_MARGIN_MS > options.now()) return cached;
      const jwt = yield* appJwt;
      const body: Record<string, unknown> = {};
      if (repositories.length > 0) body.repositories = repositories;
      if (permissions.length > 0) body.permissions = Object.fromEntries(permissions);
      const result = yield* request(
        "POST",
        `/app/installations/${installationId}/access_tokens`,
        `Bearer ${jwt}`,
        body,
      );
      const json = yield* checked("installation token", result);
      const decoded = yield* decode(InstallationToken, "installation token")(json);
      const token = { token: decoded.token, expiresAt: Date.parse(decoded.expires_at) };
      tokens.set(cacheKey, token);
      return token;
    });

  const withToken = <A>(
    installationId: number,
    repository: string,
    permissions: Readonly<Record<string, Permission>>,
    f: (authorization: string) => Effect.Effect<A, GithubError>,
  ) =>
    installationToken(installationId, { repositories: [repository], permissions }).pipe(
      Effect.flatMap(({ token }) => f(`token ${token}`)),
    );

  const repoPath = (repository: string) => `/repos/${normalizeRepository(repository)}`;

  return {
    installationToken,

    fileAt: (installationId, repository, path, ref) =>
      withToken(installationId, repository, { contents: "read" }, (auth) =>
        Effect.gen(function* () {
          const encodedPath = path.split("/").map(encodeURIComponent).join("/");
          const result = yield* request(
            "GET",
            `${repoPath(repository)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
            auth,
          );
          if (result.status === 404) return null;
          const json = yield* checked(`contents of ${path}`, result);
          const file = yield* decode(Contents, `contents of ${path}`)(json);
          if (file.type !== "file" || file.encoding !== "base64" || file.content === undefined) {
            return yield* fail(`${path} is not a file`);
          }
          const binary = atob(file.content.replace(/\s+/g, ""));
          return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
        }),
      ),

    defaultBranch: (installationId, repository) =>
      withToken(installationId, repository, { metadata: "read" }, (auth) =>
        request("GET", repoPath(repository), auth).pipe(
          Effect.flatMap((r) => checked("repository", r)),
          Effect.flatMap(decode(Repo, "repository")),
          Effect.map((r) => r.default_branch),
        ),
      ),

    branchHead: (installationId, repository, branch) =>
      withToken(installationId, repository, { contents: "read" }, (auth) =>
        Effect.gen(function* () {
          const result = yield* request(
            "GET",
            `${repoPath(repository)}/branches/${encodeURIComponent(branch)}`,
            auth,
          );
          if (result.status === 404) return null;
          const json = yield* checked(`branch ${branch}`, result);
          return (yield* decode(Branch, `branch ${branch}`)(json)).commit.sha;
        }),
      ),

    setCommitStatus: (installationId, repository, sha, status) =>
      withToken(installationId, repository, { statuses: "write" }, (auth) =>
        request("POST", `${repoPath(repository)}/statuses/${sha}`, auth, {
          state: status.state,
          description: status.description.slice(0, 140),
          target_url: status.targetUrl,
          context: status.context,
        }).pipe(
          Effect.flatMap((r) => checked("commit status", r)),
          Effect.asVoid,
        ),
      ),

    upsertPullRequestComment: (installationId, repository, number, marker, body) =>
      withToken(installationId, repository, { pull_requests: "write" }, (auth) =>
        Effect.gen(function* () {
          const fullBody = `${marker}\n${body}`;
          let existing: number | undefined;
          for (let page = 1; page <= 10 && existing === undefined; page++) {
            const result = yield* request(
              "GET",
              `${repoPath(repository)}/issues/${number}/comments?per_page=100&page=${page}`,
              auth,
            );
            const json = yield* checked("PR comments", result);
            const comments = yield* decode(Comments, "PR comments")(json);
            existing = comments.find((c) => c.body?.includes(marker))?.id;
            if (comments.length < 100) break;
          }
          const result =
            existing === undefined
              ? yield* request("POST", `${repoPath(repository)}/issues/${number}/comments`, auth, {
                  body: fullBody,
                })
              : yield* request(
                  "PATCH",
                  `${repoPath(repository)}/issues/comments/${existing}`,
                  auth,
                  { body: fullBody },
                );
          yield* checked("PR comment", result);
        }),
      ),
  };
};

export const githubLayer = (options: GithubOptions) => Layer.succeed(Github, makeGithub(options));
