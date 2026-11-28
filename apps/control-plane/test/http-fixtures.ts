import type { RouterDeps, TeamClient, UiContextInput } from "../src/api/deps.ts";
import { route } from "../src/api/router.ts";
import { PUBLIC_URL, makeTestDirectory } from "./directory-fixtures.ts";
import type { fakeFetch } from "./github-fixtures.ts";

export const makeFakeTeam = () => {
  const calls: Array<{ teamId: string; method: string; args: unknown[] }> = [];
  let failWith: string | undefined;
  const team = (teamId: string): TeamClient => {
    const record =
      <R>(method: string, result: R) =>
      async (...args: unknown[]) => {
        calls.push({ teamId, method, args });
        if (failWith) throw new Error(failWith);
        return result;
      };
    return {
      onPush: record("onPush", undefined),
      onPullRequest: record("onPullRequest", undefined),
      status: record("status", {
        servers: [],
        resources: [],
        pendingApprovals: 0,
        recentRevisions: [],
      }),
      listRevisions: record("listRevisions", []),
      approve: record("approve", undefined),
      reject: record("reject", undefined),
      listServers: record("listServers", []),
      replan: record("replan", undefined),
      listLinks: record("listLinks", []),
    };
  };
  return {
    team,
    calls,
    fail: (message: string | undefined) => {
      failWith = message;
    },
  };
};

export const makeRouter = (options: { fetch?: ReturnType<typeof fakeFetch>["fetch"] } = {}) => {
  const ctx = makeTestDirectory(options);
  const team = makeFakeTeam();
  const uiCalls: Array<{ path: string; context: UiContextInput }> = [];
  const agentCalls: string[] = [];
  const pending: Promise<unknown>[] = [];
  const deps: RouterDeps = {
    publicUrl: PUBLIC_URL,
    directory: ctx.directory,
    team: team.team,
    ui: async (request, context) => {
      uiCalls.push({ path: new URL(request.url).pathname, context });
      return new Response("ui");
    },
    agent: async (request) => {
      agentCalls.push(new URL(request.url).pathname);
      return new Response("agent");
    },
    waitUntil: (promise) => {
      pending.push(promise);
    },
  };
  const fetch = (path: string, init: RequestInit = {}) =>
    route(new Request(`${PUBLIC_URL}${path}`, init), deps);
  return {
    ...ctx,
    fetch,
    team,
    uiCalls,
    agentCalls,
    settle: () => Promise.all(pending),
  };
};

export const postJson = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: PUBLIC_URL, ...headers },
  body: JSON.stringify(body),
});

export const sessionFrom = (response: Response) =>
  /clify_session=([^;]+)/.exec(response.headers.get("Set-Cookie") ?? "")?.[1];
