/** /api/v1/*: JSON API for API tokens (`Authorization: Bearer <token>`). */
import { Result, Schema } from "effect";
import type { Principal, Scope } from "../contracts.ts";
import type { RouterDeps, TeamClient } from "./deps.ts";
import { json, jsonError, readJson } from "./respond.ts";

type TokenPrincipal = Extract<Principal, { kind: "token" }>;

const ApproveBody = Schema.Struct({ deleteData: Schema.optionalKey(Schema.Boolean) });

const Limit = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: 100 }),
);

interface Route {
  readonly method: "GET" | "POST";
  readonly pattern: RegExp;
  readonly scope: Scope;
  readonly run: (
    team: TeamClient,
    match: RegExpExecArray,
    request: Request,
    principal: TokenPrincipal,
  ) => Promise<Response>;
}

const ok = () => json({ ok: true });

const routes: ReadonlyArray<Route> = [
  {
    method: "GET",
    pattern: /^status$/,
    scope: "read",
    run: async (team) => json(await team.status()),
  },
  {
    method: "GET",
    pattern: /^revisions$/,
    scope: "read",
    run: async (team, _match, request) => {
      const raw = new URL(request.url).searchParams.get("limit");
      if (raw === null) return json(await team.listRevisions(20));
      const limit = Schema.decodeUnknownResult(Limit)(raw);
      if (Result.isFailure(limit)) return jsonError(400, "limit must be an integer from 1 to 100");
      return json(await team.listRevisions(limit.success));
    },
  },
  {
    method: "POST",
    pattern: /^revisions\/([^/]+)\/approve$/,
    scope: "deploy",
    run: async (team, match, request, principal) => {
      const body = await readJson(request, ApproveBody);
      if (Result.isFailure(body)) return jsonError(400, body.failure);
      await team.approve(match[1]!, `token:${principal.tokenId}`, body.success.deleteData ?? false);
      return ok();
    },
  },
  {
    method: "POST",
    pattern: /^revisions\/([^/]+)\/reject$/,
    scope: "deploy",
    run: async (team, match, _request, principal) => {
      await team.reject(match[1]!, `token:${principal.tokenId}`);
      return ok();
    },
  },
  {
    method: "GET",
    pattern: /^servers$/,
    scope: "read",
    run: async (team) => json(await team.listServers()),
  },
  {
    method: "GET",
    pattern: /^links$/,
    scope: "read",
    run: async (team) => json(await team.listLinks()),
  },
  {
    method: "POST",
    pattern: /^links\/([^/]+)\/replan$/,
    scope: "deploy",
    run: async (team, match) => {
      await team.replan(match[1]!);
      return ok();
    },
  },
];

/** Any scope can read; write and deploy must be granted explicitly. */
const hasScope = (principal: TokenPrincipal, scope: Scope) =>
  scope === "read" ? principal.scopes.length > 0 : principal.scopes.includes(scope);

export const handleApiV1 = async (
  request: Request,
  deps: RouterDeps,
  subpath: string,
): Promise<Response> => {
  const header = request.headers.get("Authorization");
  const apiToken = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!apiToken) return jsonError(401, "missing bearer token");
  const principal = await deps.directory.authenticate({ apiToken });
  if (principal?.kind !== "token") return jsonError(401, "invalid or expired token");

  const matching = routes.flatMap((route) => {
    const match = route.pattern.exec(subpath);
    return match ? [{ route, match }] : [];
  });
  if (matching.length === 0) return jsonError(404, "not found");
  const found = matching.find((m) => m.route.method === request.method);
  if (!found) return jsonError(405, "method not allowed");
  if (!hasScope(principal, found.route.scope)) {
    return jsonError(403, `token lacks the ${found.route.scope} scope`);
  }
  try {
    return await found.route.run(deps.team(principal.teamId), found.match, request, principal);
  } catch (error) {
    return jsonError(409, error instanceof Error ? error.message : "request failed");
  }
};
