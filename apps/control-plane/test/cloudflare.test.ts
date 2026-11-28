import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ingressBody, makeCloudflare, pathPattern, zoneCandidates } from "../src/lib/cloudflare.ts";

const creds = { apiToken: "cf-token", accountId: "acc" };
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });

const client = (handler: (url: string, init: RequestInit) => Response) => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const cf = makeCloudflare(async (url, init = {}) => {
    calls.push({
      method: init.method ?? "GET",
      url,
      ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer cf-token");
    return handler(url, init);
  });
  return { cf, calls };
};

describe("Cloudflare", () => {
  test("ingress body: one rule per hostname, then 404", () => {
    expect(
      ingressBody([
        { hostname: "b.acme.com", hostPort: 20001 },
        { hostname: "a.acme.com", hostPort: 20000 },
      ]),
    ).toEqual({
      config: {
        ingress: [
          { hostname: "a.acme.com", service: "http://127.0.0.1:20000" },
          { hostname: "b.acme.com", service: "http://127.0.0.1:20001" },
          { service: "http_status:404" },
        ],
      },
    });
  });

  test("path routes: longest path first within a host, whole host last", () => {
    expect(
      ingressBody([
        { hostname: "app.acme.com", hostPort: 1 },
        { hostname: "app.acme.com", hostPort: 2, path: "/v1" },
        { hostname: "app.acme.com", hostPort: 3, path: "/v1/realtime" },
      ]).config.ingress,
    ).toEqual([
      { hostname: "app.acme.com", path: "^/v1/realtime(/.*)?$", service: "http://127.0.0.1:3" },
      { hostname: "app.acme.com", path: "^/v1(/.*)?$", service: "http://127.0.0.1:2" },
      { hostname: "app.acme.com", service: "http://127.0.0.1:1" },
      { service: "http_status:404" },
    ]);
    expect(pathPattern("/a.b/")).toBe("^/a\\.b(/.*)?$");
  });

  test("putIngress PUTs the tunnel configuration", async () => {
    const { cf, calls } = client(() => ok({}));
    await Effect.runPromise(cf.putIngress(creds, "tun", [{ hostname: "a.acme.com", hostPort: 1 }]));
    expect(calls[0]).toEqual({
      method: "PUT",
      url: "https://api.cloudflare.com/client/v4/accounts/acc/cfd_tunnel/tun/configurations",
      body: ingressBody([{ hostname: "a.acme.com", hostPort: 1 }]),
    });
  });

  test("createTunnel is remotely managed", async () => {
    const { cf, calls } = client(() => ok({ id: "t-1", name: "x" }));
    expect(await Effect.runPromise(cf.createTunnel(creds, "clify-srv"))).toEqual({ id: "t-1" });
    expect(calls[0]!.body).toEqual({ name: "clify-srv", config_src: "cloudflare" });
  });

  test("CNAME goes in the zone with the longest matching suffix", async () => {
    expect(zoneCandidates("a.b.acme.co.uk")).toEqual([
      "a.b.acme.co.uk",
      "b.acme.co.uk",
      "acme.co.uk",
      "co.uk",
    ]);
    const { cf, calls } = client((url) => {
      if (url.includes("/zones?name=b.acme.com")) return ok([{ id: "z-sub", name: "b.acme.com" }]);
      if (url.includes("/zones?")) return ok([]);
      if (url.includes("dns_records?")) return ok([]);
      return ok({ id: "r-1" });
    });
    await Effect.runPromise(cf.upsertTunnelCname(creds, "a.b.acme.com", "tun"));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("https://api.cloudflare.com/client/v4/zones/z-sub/dns_records");
    expect(post.body).toMatchObject({
      type: "CNAME",
      name: "a.b.acme.com",
      content: "tun.cfargotunnel.com",
      proxied: true,
    });
  });

  test("existing records are updated, API errors surface", async () => {
    const { cf, calls } = client((url) => {
      if (url.includes("/zones?")) return ok([{ id: "z", name: "acme.com" }]);
      if (url.includes("dns_records?"))
        return ok([{ id: "r", name: "a.acme.com", content: "old.cfargotunnel.com" }]);
      return ok({});
    });
    await Effect.runPromise(cf.upsertTunnelCname(creds, "a.acme.com", "tun"));
    expect(calls.at(-1)).toMatchObject({
      method: "PUT",
      url: expect.stringContaining("/dns_records/r"),
    });

    const failing = client(() =>
      Response.json(
        { success: false, errors: [{ code: 1, message: "bad token" }] },
        { status: 403 },
      ),
    );
    const result = await Effect.runPromise(Effect.result(failing.cf.tunnelToken(creds, "tun")));
    expect(result._tag === "Failure" && result.failure.message).toContain("bad token");
  });
});
