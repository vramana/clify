import { describe, expect, test } from "bun:test";
import { Effect, References } from "effect";
import {
  AgentGateway,
  agentRequest,
  SERVER_ID_HEADER,
  TEAM_ID_HEADER,
} from "../src/server/agent-http.ts";

const BASE = "https://clify.test";

const makeGateway = () => {
  const calls = {
    redeemed: [] as Array<[string, string]>,
    enrolled: [] as string[],
    forwarded: [] as Array<{ serverId: string; request: Request }>,
  };
  const gateway: AgentGateway["Service"] = {
    redeemEnrollment: async (token, hostname) => {
      calls.redeemed.push([token, hostname]);
      return token === "good"
        ? { teamId: "t_1", serverId: "srv_01", agentToken: "agent-secret" }
        : null;
    },
    authenticateAgent: async (token) =>
      token === "agent-secret" ? { teamId: "t_1", serverId: "srv_01" } : null,
    markEnrolled: async (serverId) => {
      calls.enrolled.push(serverId);
    },
    forwardConnect: async (serverId, request) => {
      calls.forwarded.push({ serverId, request });
      return new Response("upgraded", { status: 200 });
    },
  };
  const send = (request: Request) =>
    Effect.runPromise(
      agentRequest(request).pipe(
        Effect.provideService(AgentGateway, gateway),
        Effect.provideService(References.MinimumLogLevel, "None"),
      ),
    );
  return { calls, send, gateway };
};

const enroll = (body: unknown) =>
  new Request(`${BASE}/agent/enroll`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const connect = (headers: Record<string, string>) =>
  new Request(`${BASE}/agent/connect`, { headers });

describe("POST /agent/enroll", () => {
  test("redeems the token and marks the server enrolled", async () => {
    const { send, calls } = makeGateway();
    const res = await send(enroll({ enrollmentToken: "good", hostname: "vps-1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ serverId: "srv_01", agentToken: "agent-secret" });
    expect(calls.redeemed).toEqual([["good", "vps-1"]]);
    expect(calls.enrolled).toEqual(["srv_01"]);
  });

  test("401 for invalid, expired or used tokens", async () => {
    const { send, calls } = makeGateway();
    const res = await send(enroll({ enrollmentToken: "used", hostname: "vps-1" }));
    expect(res.status).toBe(401);
    expect(calls.enrolled).toEqual([]);
  });

  test("400 for malformed bodies, 405 for other methods", async () => {
    const { send, calls } = makeGateway();
    expect((await send(enroll("{"))).status).toBe(400);
    expect((await send(enroll({ enrollmentToken: "good" }))).status).toBe(400);
    expect((await send(enroll({ enrollmentToken: "", hostname: "x" }))).status).toBe(400);
    expect((await send(new Request(`${BASE}/agent/enroll`))).status).toBe(405);
    expect(calls.redeemed).toEqual([]);
  });

  test("still succeeds when marking the server enrolled fails", async () => {
    const { gateway } = makeGateway();
    const failing = { ...gateway, markEnrolled: () => Promise.reject(new Error("down")) };
    const res = await Effect.runPromise(
      agentRequest(enroll({ enrollmentToken: "good", hostname: "vps-1" })).pipe(
        Effect.provideService(AgentGateway, failing),
        Effect.provideService(References.MinimumLogLevel, "None"),
      ),
    );
    expect(res.status).toBe(200);
  });
});

describe("GET /agent/connect", () => {
  test("requires a WebSocket upgrade", async () => {
    const { send } = makeGateway();
    const res = await send(connect({ authorization: "Bearer agent-secret" }));
    expect(res.status).toBe(426);
  });

  test("requires a valid bearer token", async () => {
    const { send, calls } = makeGateway();
    expect((await send(connect({ upgrade: "websocket" }))).status).toBe(401);
    expect((await send(connect({ upgrade: "websocket", authorization: "Basic abc" }))).status).toBe(
      401,
    );
    expect(
      (await send(connect({ upgrade: "websocket", authorization: "Bearer wrong" }))).status,
    ).toBe(401);
    expect(calls.forwarded).toEqual([]);
  });

  test("forwards to the server's DO with trusted headers only", async () => {
    const { send, calls } = makeGateway();
    const res = await send(
      connect({
        upgrade: "websocket",
        authorization: "Bearer agent-secret",
        [SERVER_ID_HEADER]: "srv_evil",
        [TEAM_ID_HEADER.toUpperCase()]: "t_evil",
      }),
    );
    expect(await res.text()).toBe("upgraded");
    const [forwarded] = calls.forwarded;
    expect(forwarded?.serverId).toBe("srv_01");
    expect(forwarded?.request.headers.get(SERVER_ID_HEADER)).toBe("srv_01");
    expect(forwarded?.request.headers.get(TEAM_ID_HEADER)).toBe("t_1");
    expect(forwarded?.request.headers.get("authorization")).toBeNull();
    expect(forwarded?.request.headers.get("upgrade")).toBe("websocket");
  });

  test("unknown paths are 404", async () => {
    const { send } = makeGateway();
    expect((await send(new Request(`${BASE}/agent/other`))).status).toBe(404);
  });
});
