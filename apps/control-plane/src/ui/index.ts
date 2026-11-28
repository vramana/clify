import { Schema } from "effect";
import type { Principal } from "../contracts.ts";
import type { Env } from "../env.ts";
import {
  directoryRpc,
  errorMessage,
  forbidden,
  notFoundPage,
  type Page,
  render,
  teamRpc,
} from "./context.ts";
import { BodyTooLarge, decodeWith, readForm, text } from "./forms.ts";
import { html } from "./html.ts";
import { newNonce, redirect } from "./layout.ts";
import { approvalsView, approve, reject } from "./pages/approvals.ts";
import { invitePage, loginPage, safeNext, setupPage, signedOutNotFound } from "./pages/auth.ts";
import { githubView, rotateSecret, savePrivateKey } from "./pages/github.ts";
import { linkRepo, linksView, replan, unlinkRepo } from "./pages/links.ts";
import { createInvite, membersView, removeMember } from "./pages/members.ts";
import { addServer, reenrollServer, removeServer, serversView } from "./pages/servers.ts";
import {
  deleteS3,
  removeCloudflare,
  removeWebhook,
  saveBackupKey,
  saveCloudflare,
  saveS3,
  saveWebhook,
  settingsView,
} from "./pages/settings.ts";
import { deployLogPage, statusPage } from "./pages/status.ts";
import { createToken, revokeToken, tokensView } from "./pages/tokens.ts";
import { deleteVariable, setVariable, variablesView } from "./pages/variables.ts";

export interface UiContext {
  /** null when not signed in: render the sign-in page (or the invite / setup page). */
  readonly principal: Principal | null;
  /** Display name of the signed-in user, when principal is a user. */
  readonly userName?: string;
  /** True for 5 minutes after the user passes POST /auth/reauth/verify. Required to approve plans. */
  readonly recentlyVerified: boolean;
}

/** Who may use a route: "owner" routes are refused to members with a 403 page. */
type Access = "owner" | "member";
/** `null` means the thing named in the path doesn't exist: 404. */
type Handler = (page: Page, params: ReadonlyArray<string>) => Promise<Response | null>;

interface Route {
  readonly method: "GET" | "POST";
  readonly pattern: RegExp;
  readonly access: Access;
  readonly handler: Handler;
}

const route = (method: Route["method"], path: string, access: Access, handler: Handler): Route => ({
  method,
  pattern: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`),
  access,
  handler,
});

const SwitchTeam = Schema.Struct({ teamId: text("Choose a team.", 100) });
const decodeSwitchTeam = decodeWith(SwitchTeam);

const switchTeam: Handler = async (page) => {
  const decoded = decodeSwitchTeam(await readForm(page.request));
  const teamId = decoded.ok ? decoded.value.teamId : "";
  if (!page.teams.some((t) => t.teamId === teamId))
    return forbidden(page, "You are not a member of that team.");
  return redirect("/?flash=team-switched", {
    "Set-Cookie": `clify_team=${encodeURIComponent(teamId)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
  });
};

const ROUTES: ReadonlyArray<Route> = [
  route("GET", "/", "member", (p) => statusPage(p)),
  route("POST", "/team", "member", switchTeam),
  route("GET", "/deploys/:server/:command", "member", (p, [s, c]) => deployLogPage(p, s!, c!)),

  route("GET", "/servers", "member", (p) => serversView(p)),
  route("POST", "/servers", "owner", (p) => addServer(p)),
  route("POST", "/servers/:id/reenroll", "owner", (p, [id]) => reenrollServer(p, id!)),
  route("POST", "/servers/:id/remove", "owner", (p, [id]) => removeServer(p, id!)),

  route("GET", "/links", "member", (p) => linksView(p)),
  route("POST", "/links", "owner", (p) => linkRepo(p)),
  route("POST", "/links/:id/unlink", "owner", (p, [id]) => unlinkRepo(p, id!)),
  route("POST", "/links/:id/replan", "owner", (p, [id]) => replan(p, id!)),

  route("GET", "/variables", "member", (p) => variablesView(p)),
  route("POST", "/variables", "member", (p) => setVariable(p)),
  route("POST", "/variables/delete", "member", (p) => deleteVariable(p)),

  route("GET", "/approvals", "member", (p) => approvalsView(p)),
  route("POST", "/approvals/:id/approve", "member", (p, [id]) => approve(p, id!)),
  route("POST", "/approvals/:id/reject", "member", (p, [id]) => reject(p, id!)),

  route("GET", "/settings", "member", (p) => settingsView(p)),
  route("POST", "/settings/cloudflare", "owner", (p) => saveCloudflare(p)),
  route("POST", "/settings/cloudflare/remove", "owner", (p) => removeCloudflare(p)),
  route("POST", "/settings/s3", "owner", (p) => saveS3(p)),
  route("POST", "/settings/s3/delete", "owner", (p) => deleteS3(p)),
  route("POST", "/settings/webhook", "owner", (p) => saveWebhook(p)),
  route("POST", "/settings/webhook/remove", "owner", (p) => removeWebhook(p)),
  route("POST", "/settings/backup-key", "owner", (p) => saveBackupKey(p)),

  route("GET", "/members", "owner", (p) => membersView(p)),
  route("POST", "/members/invite", "owner", (p) => createInvite(p)),
  route("POST", "/members/:id/remove", "owner", (p, [id]) => removeMember(p, id!)),

  route("GET", "/tokens", "owner", (p) => tokensView(p)),
  route("POST", "/tokens", "owner", (p) => createToken(p)),
  route("POST", "/tokens/:id/revoke", "owner", (p, [id]) => revokeToken(p, id!)),

  route("GET", "/github", "owner", (p) => githubView(p)),
  route("POST", "/github/rotate-secret", "owner", (p) => rotateSecret(p)),
  route("POST", "/github/private-key", "owner", (p) => savePrivateKey(p)),
];

const OWNER_ONLY =
  "Only team owners can do this. Ask an owner of this team to make the change or to make you an owner.";

const match = (method: string, path: string) => {
  for (const r of ROUTES) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(path);
    if (!m) continue;
    try {
      return { route: r, params: m.slice(1).map(decodeURIComponent) };
    } catch {
      return null;
    }
  }
  return null;
};

const INVITE_TOKEN = /^\/invite\/([A-Za-z0-9_-]{16,200})$/;

/**
 * Server-rendered HTML pages and their form posts. Mounted by src/http.ts for every path
 * not handled by /auth, /agent, /webhooks or /api. Owned by the UI module.
 */
export const handleUi = async (
  request: Request,
  env: Env,
  context: UiContext,
): Promise<Response> => {
  const url = new URL(request.url);
  const method = request.method === "HEAD" ? "GET" : request.method;
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : "/";
  const nonce = newNonce();
  // API-token principals never get UI pages: they are treated as signed out.
  const principal = context.principal?.kind === "user" ? context.principal : null;

  if (method === "GET") {
    if (path === "/login")
      return principal
        ? redirect(safeNext(url.searchParams.get("next")))
        : loginPage(nonce, safeNext(url.searchParams.get("next")));
    if (path === "/setup") return principal ? redirect("/") : setupPage(nonce, env);
    const invite = INVITE_TOKEN.exec(path);
    if (invite) return invitePage(nonce, invite[1]!);
  }

  if (!principal) {
    if (method !== "GET") return redirect("/login");
    const known = match("GET", path) !== null;
    if (!known) return signedOutNotFound(nonce);
    const next = path + url.search;
    return redirect(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`);
  }

  const directory = directoryRpc(env);
  const teams = await directory.teamsOfUser(principal.userId);
  const page: Page = {
    request,
    url,
    env,
    nonce,
    recentlyVerified: context.recentlyVerified,
    user: {
      userId: principal.userId,
      teamId: principal.teamId,
      role: principal.role,
      name: context.userName ?? "You",
    },
    teams,
    directory,
    team: teamRpc(env, principal.teamId),
  };

  const found = match(method, path);
  if (!found) return notFoundPage(page);
  if (found.route.access === "owner" && principal.role !== "owner")
    return forbidden(page, OWNER_ONLY);

  try {
    return (await found.route.handler(page, found.params)) ?? notFoundPage(page);
  } catch (err) {
    if (err instanceof BodyTooLarge)
      return render(
        page,
        "Form too large",
        html`<p>The form was larger than 64 KB. Shorten it.</p>`,
        {
          status: 413,
        },
      );
    return render(
      page,
      "Something went wrong",
      html`<p class="flash error" role="alert">${errorMessage(err)}</p>
        <p>
          Nothing was changed if the action did not complete. <a href="${path}">Try again</a>.
        </p>`,
      { status: 500 },
    );
  }
};
