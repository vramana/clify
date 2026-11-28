/** POST /webhooks/github and the GitHub App manifest / installation redirects. */
import { Result } from "effect";
import type { RouterDeps } from "../api/deps.ts";
import { redirect, text } from "../api/respond.ts";
import type { SessionInfo } from "../directory/directory.ts";
import { parseWebhook } from "./webhook.ts";

const MAX_WEBHOOK_BODY = 25 * 1024 * 1024;

export const handleGithubWebhook = async (request: Request, deps: RouterDeps) => {
  if (request.method !== "POST") return text("method not allowed", 405);
  const body = await request.text();
  if (body.length > MAX_WEBHOOK_BODY) return text("payload too large", 413);
  const signature = request.headers.get("X-Hub-Signature-256");
  if (!(await deps.directory.verifyGithubWebhook(body, signature))) {
    return text("invalid signature", 401);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return text("invalid JSON", 400);
  }
  const parsed = parseWebhook(request.headers.get("X-GitHub-Event") ?? "", payload);
  if (Result.isFailure(parsed)) return text(parsed.failure, 400);
  const event = parsed.success;

  switch (event.kind) {
    case "push":
    case "pull_request": {
      deps.waitUntil(
        (async () => {
          const teamId = await deps.directory.teamForInstallation(event.event.installationId);
          if (!teamId) return;
          const team = deps.team(teamId);
          await (event.kind === "push"
            ? team.onPush(event.event)
            : team.onPullRequest(event.event));
        })().catch((error: unknown) => console.error("webhook dispatch failed", error)),
      );
      return new Response(null, { status: 202 });
    }
    case "installation":
      await (event.action === "upsert"
        ? deps.directory.recordInstallation(event.installationId, event.account)
        : deps.directory.removeInstallation(event.installationId));
      return new Response(null, { status: 204 });
    case "ignored":
      return new Response(null, { status: 204 });
  }
};

const GITHUB_PAGE = "/github";

/** GET /github/{setup,callback,install,installed}. Returns null for other paths. */
export const handleGithubFlow = async (
  request: Request,
  deps: RouterDeps,
  path: string,
  session: SessionInfo | null,
): Promise<Response | null> => {
  const routes = ["/github/setup", "/github/callback", "/github/install", "/github/installed"];
  if (!routes.includes(path)) return null;
  if (request.method !== "GET") return text("method not allowed", 405);
  if (!session) return redirect("/");
  const { userId, teamId, role } = session.principal;
  const params = new URL(request.url).searchParams;
  const fail = (outcome: { status: number; error: string }) => text(outcome.error, outcome.status);

  switch (path) {
    case "/github/setup": {
      if (role !== "owner") return text("only team owners can set up the GitHub App", 403);
      const outcome = await deps.directory.githubSetup({ userId, teamId });
      if (!outcome.ok) return fail(outcome);
      return new Response(outcome.html, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    case "/github/callback": {
      const code = params.get("code");
      const state = params.get("state");
      if (!code || !state) return text("missing code or state", 400);
      const outcome = await deps.directory.githubCallback({ userId, code, state });
      return outcome.ok ? redirect(GITHUB_PAGE) : fail(outcome);
    }
    case "/github/install": {
      if (role !== "owner") return text("only team owners can install the GitHub App", 403);
      const outcome = await deps.directory.githubInstallStart({ userId, teamId });
      return outcome.ok ? redirect(outcome.redirect) : fail(outcome);
    }
    default: {
      const installationId = Number(params.get("installation_id"));
      const state = params.get("state");
      // GitHub also sends people here after they change an installation on github.com,
      // without a state; there is nothing to link then.
      if (!state) return redirect(GITHUB_PAGE);
      if (!Number.isSafeInteger(installationId) || installationId <= 0) {
        return text("missing installation_id", 400);
      }
      const outcome = await deps.directory.githubInstalled({ userId, installationId, state });
      return outcome.ok ? redirect(GITHUB_PAGE) : fail(outcome);
    }
  }
};
