import type { DirectoryRpc, Role, TeamId, TeamRpc, UserId } from "../contracts.ts";
import { directoryStub, type Env, teamStub } from "../env.ts";
import type { FieldErrors, FormInput } from "./forms.ts";
import { html, type Child } from "./html.ts";
import { type Flash, htmlResponse, type Shell } from "./layout.ts";

// Stubs are typed from the DO classes; the UI codes against the RPC contracts.
export const directoryRpc = (env: Env): DirectoryRpc =>
  directoryStub(env) as unknown as DirectoryRpc;
export const teamRpc = (env: Env, teamId: TeamId): TeamRpc =>
  teamStub(env, teamId) as unknown as TeamRpc;

export interface Page {
  readonly request: Request;
  readonly url: URL;
  readonly env: Env;
  readonly nonce: string;
  readonly recentlyVerified: boolean;
  readonly user: {
    readonly userId: UserId;
    readonly teamId: TeamId;
    readonly role: Role;
    readonly name: string;
  };
  readonly teams: ReadonlyArray<{
    readonly teamId: TeamId;
    readonly name: string;
    readonly role: Role;
  }>;
  readonly directory: DirectoryRpc;
  readonly team: TeamRpc;
}

/** What a page view gets after a failed or one-time form post. */
export interface FormState {
  readonly form?: string;
  readonly errors?: FieldErrors;
  readonly values?: FormInput;
}

export const value = (state: FormState, form: string, name: string): string | undefined => {
  if (state.form !== form) return undefined;
  const v = state.values?.[name];
  return typeof v === "string" ? v : undefined;
};

export const errorsFor = (state: FormState, form: string): FieldErrors | undefined =>
  state.form === form ? state.errors : undefined;

/** Flash messages are looked up by key so a crafted link can't put arbitrary text on a page. */
const FLASH: Record<string, Flash> = {
  "team-switched": { tone: "ok", message: "Switched team." },
  "server-removed": { tone: "ok", message: "Server removed. Its agent can no longer connect." },
  "link-added": { tone: "ok", message: "Repository linked. Its coolify.json is being planned." },
  "link-removed": { tone: "ok", message: "Repository unlinked." },
  "replan-started": {
    tone: "ok",
    message: "Planning again. Refresh in a moment to see the result.",
  },
  "variable-set": { tone: "ok", message: "Variable saved." },
  "variable-deleted": { tone: "ok", message: "Variable deleted." },
  "plan-approved": { tone: "ok", message: "Plan approved. Applying changes." },
  "plan-rejected": { tone: "ok", message: "Plan rejected. Nothing was changed." },
  "cloudflare-saved": { tone: "ok", message: "Cloudflare credentials saved." },
  "cloudflare-removed": { tone: "ok", message: "Cloudflare credentials removed." },
  "storage-saved": { tone: "ok", message: "S3 storage saved." },
  "storage-deleted": { tone: "ok", message: "S3 storage deleted." },
  "webhook-saved": { tone: "ok", message: "Alert webhook saved." },
  "webhook-removed": { tone: "ok", message: "Alert webhook removed." },
  "backup-key-saved": { tone: "ok", message: "Backup public key saved." },
  "member-removed": { tone: "ok", message: "Member removed." },
  "token-revoked": { tone: "ok", message: "Token revoked. Requests using it now fail." },
  "github-secret-rotated": { tone: "ok", message: "Webhook secret rotated and updated on GitHub." },
  "github-key-saved": { tone: "ok", message: "GitHub App private key replaced." },
};

export const flashFrom = (url: URL): Flash | undefined => {
  const key = url.searchParams.get("flash");
  return key === null ? undefined : FLASH[key];
};

export const shellFor = (page: Page, title: string, flash?: Flash): Shell => ({
  title,
  nonce: page.nonce,
  path: page.url.pathname,
  user: { name: page.user.name, role: page.user.role, teamId: page.user.teamId, teams: page.teams },
  flash: flash ?? flashFrom(page.url),
});

export const render = (
  page: Page,
  title: string,
  body: Child,
  opts: { readonly status?: number; readonly flash?: Flash } = {},
): Response =>
  htmlResponse(
    shellFor(page, title, opts.flash),
    html`<h1>${title}</h1>
      ${body}`,
    opts.status ?? 200,
  );

export const forbidden = (page: Page, message: string): Response =>
  render(
    page,
    "Not allowed",
    html`<p>${message}</p>
      <p><a href="/">Back to status</a></p>`,
    {
      status: 403,
    },
  );

export const notFoundPage = (page: Page, message = "There is no page at this address."): Response =>
  render(
    page,
    "Not found",
    html`<p>${message}</p>
      <p><a href="/">Back to status</a></p>`,
    {
      status: 404,
    },
  );

export const errorMessage = (err: unknown): string =>
  err instanceof Error && err.message ? err.message : "The request failed. Try again.";
