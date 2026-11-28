/**
 * Cloudflare API client for tunnels (remotely managed ingress) and proxied DNS records.
 * Every response is decoded with Schema.
 */
import { Context, Effect, Layer, Schema } from "effect";
import type { FetchFn } from "./github.ts";

export class CloudflareError extends Schema.TaggedError<CloudflareError>()("CloudflareError", {
  message: Schema.String,
}) {}

export interface CloudflareCredentials {
  readonly apiToken: string;
  readonly accountId: string;
}

export interface IngressRoute {
  readonly hostname: string;
  readonly hostPort: number;
  /** Path prefix, e.g. "/v1". Absent = the whole host. */
  readonly path?: string;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** cloudflared matches `path` as a regular expression; anchor it as a prefix on a segment boundary. */
export const pathPattern = (prefix: string): string =>
  `^${escapeRegex(prefix.replace(/\/+$/, ""))}(/.*)?$`;

const API = "https://api.cloudflare.com/client/v4";

/**
 * Tunnel configuration body: one rule per hostname (and path), then the mandatory catch-all.
 * cloudflared takes the first matching rule, so within a hostname the longest path comes first
 * and the whole-host rule last.
 */
export const ingressBody = (routes: ReadonlyArray<IngressRoute>) => ({
  config: {
    ingress: [
      ...[...routes]
        .sort(
          (a, b) =>
            a.hostname.localeCompare(b.hostname) ||
            (b.path ?? "").length - (a.path ?? "").length ||
            (a.path ?? "").localeCompare(b.path ?? ""),
        )
        .map((r) => ({
          hostname: r.hostname,
          ...(r.path === undefined || r.path === "" || r.path === "/"
            ? {}
            : { path: pathPattern(r.path) }),
          service: `http://127.0.0.1:${r.hostPort}`,
        })),
      { service: "http_status:404" },
    ],
  },
});

export const tunnelTarget = (tunnelId: string): string => `${tunnelId}.cfargotunnel.com`;

/** Candidate zone names for a hostname, longest first ("a.b.example.com" -> "a.b.example.com", "b.example.com", "example.com"). */
export const zoneCandidates = (hostname: string): string[] => {
  const labels = hostname.toLowerCase().split(".");
  const out: string[] = [];
  for (let i = 0; i < labels.length - 1; i++) out.push(labels.slice(i).join("."));
  return out;
};

const Envelope = Schema.Struct({
  success: Schema.Boolean,
  errors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ code: Schema.optionalKey(Schema.Number), message: Schema.String }),
    ),
  ),
  result: Schema.optionalKey(Schema.Unknown),
});
const Tunnel = Schema.Struct({ id: Schema.String });
const Zones = Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }));
const Records = Schema.Array(
  Schema.Struct({ id: Schema.String, name: Schema.String, content: Schema.String }),
);

export interface CloudflareApi {
  createTunnel(
    creds: CloudflareCredentials,
    name: string,
  ): Effect.Effect<{ id: string }, CloudflareError>;
  deleteTunnel(
    creds: CloudflareCredentials,
    tunnelId: string,
  ): Effect.Effect<void, CloudflareError>;
  tunnelToken(
    creds: CloudflareCredentials,
    tunnelId: string,
  ): Effect.Effect<string, CloudflareError>;
  putIngress(
    creds: CloudflareCredentials,
    tunnelId: string,
    routes: ReadonlyArray<IngressRoute>,
  ): Effect.Effect<void, CloudflareError>;
  /** Creates or updates a proxied CNAME `hostname` -> `<tunnelId>.cfargotunnel.com`. */
  upsertTunnelCname(
    creds: CloudflareCredentials,
    hostname: string,
    tunnelId: string,
  ): Effect.Effect<void, CloudflareError>;
  deleteCname(creds: CloudflareCredentials, hostname: string): Effect.Effect<void, CloudflareError>;
}

export class Cloudflare extends Context.Service<Cloudflare, CloudflareApi>()(
  "clify/lib/cloudflare/Cloudflare",
) {}

export const makeCloudflare = (fetchFn: FetchFn): CloudflareApi => {
  const call = (
    creds: CloudflareCredentials,
    method: string,
    path: string,
    body?: unknown,
  ): Effect.Effect<unknown, CloudflareError> =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: async () => {
          const res = await fetchFn(`${API}${path}`, {
            method,
            headers: {
              authorization: `Bearer ${creds.apiToken}`,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          const text = await res.text();
          try {
            return { status: res.status, json: JSON.parse(text) as unknown };
          } catch {
            return { status: res.status, json: null };
          }
        },
        catch: (e) =>
          new CloudflareError({ message: `Cloudflare ${method} ${path} failed: ${String(e)}` }),
      });
      const envelope = yield* Schema.decodeUnknownEffect(Envelope)(response.json).pipe(
        Effect.mapError(
          () =>
            new CloudflareError({
              message: `Cloudflare ${method} ${path}: unexpected response (HTTP ${response.status})`,
            }),
        ),
      );
      if (!envelope.success) {
        const detail = (envelope.errors ?? []).map((e) => e.message).join("; ");
        return yield* new CloudflareError({
          message: `Cloudflare ${method} ${path}: ${detail || `HTTP ${response.status}`}`,
        });
      }
      return envelope.result;
    });

  const decode =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, what: string) =>
    (value: unknown) =>
      Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(() => new CloudflareError({ message: `unexpected Cloudflare ${what}` })),
      );

  const tunnelPath = (creds: CloudflareCredentials, tunnelId: string) =>
    `/accounts/${creds.accountId}/cfd_tunnel/${encodeURIComponent(tunnelId)}`;

  const findZone = (creds: CloudflareCredentials, hostname: string) =>
    Effect.gen(function* () {
      for (const name of zoneCandidates(hostname)) {
        const zones = yield* call(
          creds,
          "GET",
          `/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(creds.accountId)}`,
        ).pipe(Effect.flatMap(decode(Zones, "zone list")));
        const zone = zones.find((z) => z.name === name);
        if (zone) return zone.id;
      }
      return yield* new CloudflareError({
        message: `no Cloudflare zone in this account covers ${hostname}`,
      });
    });

  const findRecords = (creds: CloudflareCredentials, zoneId: string, hostname: string) =>
    call(
      creds,
      "GET",
      `/zones/${zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`,
    ).pipe(Effect.flatMap(decode(Records, "DNS record list")));

  return {
    createTunnel: (creds, name) =>
      call(creds, "POST", `/accounts/${creds.accountId}/cfd_tunnel`, {
        name,
        config_src: "cloudflare",
      }).pipe(Effect.flatMap(decode(Tunnel, "tunnel"))),

    deleteTunnel: (creds, tunnelId) =>
      Effect.gen(function* () {
        // A tunnel with live connections cannot be deleted; drop them first.
        yield* call(creds, "DELETE", `${tunnelPath(creds, tunnelId)}/connections`).pipe(
          Effect.ignore,
        );
        yield* call(creds, "DELETE", tunnelPath(creds, tunnelId));
      }),

    tunnelToken: (creds, tunnelId) =>
      call(creds, "GET", `${tunnelPath(creds, tunnelId)}/token`).pipe(
        Effect.flatMap(decode(Schema.String, "tunnel token")),
      ),

    putIngress: (creds, tunnelId, routes) =>
      call(creds, "PUT", `${tunnelPath(creds, tunnelId)}/configurations`, ingressBody(routes)).pipe(
        Effect.asVoid,
      ),

    upsertTunnelCname: (creds, hostname, tunnelId) =>
      Effect.gen(function* () {
        const zoneId = yield* findZone(creds, hostname);
        const record = {
          type: "CNAME",
          name: hostname,
          content: tunnelTarget(tunnelId),
          proxied: true,
          comment: "managed by clify",
        };
        const existing = yield* findRecords(creds, zoneId, hostname);
        const first = existing[0];
        if (first === undefined) {
          yield* call(creds, "POST", `/zones/${zoneId}/dns_records`, record);
        } else if (first.content !== record.content) {
          yield* call(creds, "PUT", `/zones/${zoneId}/dns_records/${first.id}`, record);
        }
      }),

    deleteCname: (creds, hostname) =>
      Effect.gen(function* () {
        const zoneId = yield* findZone(creds, hostname);
        const existing = yield* findRecords(creds, zoneId, hostname);
        for (const record of existing) {
          if (!record.content.endsWith(".cfargotunnel.com")) continue;
          yield* call(creds, "DELETE", `/zones/${zoneId}/dns_records/${record.id}`);
        }
      }),
  };
};

export const cloudflareLayer = (fetchFn: FetchFn) =>
  Layer.succeed(Cloudflare, makeCloudflare(fetchFn));
