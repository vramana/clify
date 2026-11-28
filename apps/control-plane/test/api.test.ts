import { describe, expect, test } from "bun:test";
import type { Scope } from "../src/contracts.ts";
import { setupOwner } from "./directory-fixtures.ts";
import { makeRouter } from "./http-fixtures.ts";

const withToken = async (scopes: Scope[], expiresInDays: number | null = null) => {
  const router = makeRouter();
  const owner = await setupOwner(router.directory);
  const { id, token } = await router.directory.createApiToken({
    teamId: owner.teamId,
    name: "ci",
    scopes,
    expiresInDays,
  });
  const call = (path: string, init: RequestInit = {}) =>
    router.fetch(`/api/v1/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...init.headers },
    });
  return { router, owner, tokenId: id, call };
};

describe("/api/v1", () => {
  test("needs a valid bearer token", async () => {
    const { router, call, owner } = await withToken(["read"], 1);
    expect((await router.fetch("/api/v1/status")).status).toBe(401);
    expect(
      (await router.fetch("/api/v1/status", { headers: { Authorization: "Bearer nope" } })).status,
    ).toBe(401);
    // A session cookie is not an API credential.
    expect(
      (
        await router.fetch("/api/v1/status", {
          headers: { Cookie: `clify_session=${owner.sessionToken}` },
        })
      ).status,
    ).toBe(401);
    expect((await call("status")).status).toBe(200);
    router.clock.now += 24 * 60 * 60 * 1000;
    expect((await call("status")).status).toBe(401);
  });

  test("read endpoints map onto the token's team", async () => {
    const { router, owner, call } = await withToken(["read"]);
    const status = await call("status");
    expect(await status.json()).toEqual({
      servers: [],
      resources: [],
      pendingApprovals: 0,
      recentRevisions: [],
    });
    expect(await (await call("servers")).json()).toEqual([]);
    expect(await (await call("links")).json()).toEqual([]);
    expect((await call("revisions")).status).toBe(200);
    expect((await call("revisions?limit=5")).status).toBe(200);
    expect((await call("revisions?limit=500")).status).toBe(400);
    expect((await call("revisions?limit=abc")).status).toBe(400);
    expect(router.team.calls.map((c) => [c.teamId, c.method, c.args])).toEqual([
      [owner.teamId, "status", []],
      [owner.teamId, "listServers", []],
      [owner.teamId, "listLinks", []],
      [owner.teamId, "listRevisions", [20]],
      [owner.teamId, "listRevisions", [5]],
    ]);
  });

  test("deploy actions need the deploy scope", async () => {
    const reader = await withToken(["read", "write"]);
    const approve = await reader.call("revisions/rev_1/approve", { method: "POST", body: "{}" });
    expect(approve.status).toBe(403);
    expect(await approve.json()).toEqual({ error: "token lacks the deploy scope" });
    expect((await reader.call("links/l_1/replan", { method: "POST" })).status).toBe(403);
    expect(reader.router.team.calls).toEqual([]);

    const deployer = await withToken(["deploy"]);
    const ok = await deployer.call("revisions/rev_1/approve", {
      method: "POST",
      body: JSON.stringify({ deleteData: true }),
    });
    expect(await ok.json()).toEqual({ ok: true });
    await deployer.call("revisions/rev_2/approve", { method: "POST" });
    await deployer.call("revisions/rev_3/reject", { method: "POST" });
    await deployer.call("links/l_1/replan", { method: "POST" });
    const by = `token:${deployer.tokenId}`;
    expect(deployer.router.team.calls.map((c) => [c.method, c.args])).toEqual([
      ["approve", ["rev_1", by, true]],
      ["approve", ["rev_2", by, false]],
      ["reject", ["rev_3", by]],
      ["replan", ["l_1"]],
    ]);
    // Any scope can read.
    expect((await deployer.call("status")).status).toBe(200);
  });

  test("bad bodies, unknown routes, wrong methods and team errors", async () => {
    const { router, call } = await withToken(["read", "deploy"]);
    expect(
      (
        await call("revisions/rev_1/approve", {
          method: "POST",
          body: JSON.stringify({ deleteData: "yes" }),
        })
      ).status,
    ).toBe(400);
    expect((await call("nope")).status).toBe(404);
    expect((await call("status", { method: "POST" })).status).toBe(405);
    expect((await call("revisions/rev_1/approve")).status).toBe(405);
    router.team.fail("revision rev_9 is not awaiting approval");
    const failed = await call("revisions/rev_9/approve", { method: "POST" });
    expect(failed.status).toBe(409);
    expect(await failed.json()).toEqual({ error: "revision rev_9 is not awaiting approval" });
  });
});
