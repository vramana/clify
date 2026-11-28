/** Worker request routing, independent of the Cloudflare bindings so tests can drive it. */
import { handleAuth } from "../auth/routes.ts";
import { SESSION_COOKIE, TEAM_COOKIE, readCookie } from "../auth/cookies.ts";
import { handleGithubFlow, handleGithubWebhook } from "../github/routes.ts";
import type { RouterDeps } from "./deps.ts";
import { jsonError, text } from "./respond.ts";
import { handleApiV1 } from "./v1.ts";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const route = async (request: Request, deps: RouterDeps): Promise<Response> => {
  const path = new URL(request.url).pathname;

  if (path === "/healthz") return text("ok");
  if (path.startsWith("/agent/")) return deps.agent(request);
  if (path === "/webhooks/github") return handleGithubWebhook(request, deps);
  if (path.startsWith("/api/v1/")) return handleApiV1(request, deps, path.slice("/api/v1/".length));

  const sessionToken = readCookie(request, SESSION_COOKIE);
  const isAuth = path.startsWith("/auth/");
  // CSRF: cookie-authenticated writes (and every /auth call) must come from our own pages.
  if (
    !SAFE_METHODS.has(request.method) &&
    (sessionToken !== undefined || isAuth) &&
    request.headers.get("Origin") !== new URL(deps.publicUrl).origin
  ) {
    return isAuth ? jsonError(403, "bad origin") : text("bad origin", 403);
  }

  if (isAuth) return handleAuth(request, deps, path, sessionToken);

  const teamId = readCookie(request, TEAM_COOKIE);
  const session = sessionToken
    ? await deps.directory.resolveSession({ sessionToken, ...(teamId ? { teamId } : {}) })
    : null;

  const github = await handleGithubFlow(request, deps, path, session);
  if (github) return github;

  return deps.ui(
    request,
    session
      ? {
          principal: session.principal,
          userName: session.userName,
          recentlyVerified: session.recentlyVerified,
        }
      : { principal: null, recentlyVerified: false },
  );
};
