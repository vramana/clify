import type { Principal } from "../contracts.ts";
import type { Env } from "../env.ts";

export interface UiContext {
  /** null when not signed in: render the sign-in page (or the invite / setup page). */
  readonly principal: Principal | null;
  /** Display name of the signed-in user, when principal is a user. */
  readonly userName?: string;
  /** True for 5 minutes after the user passes POST /auth/reauth/verify. Required to approve plans. */
  readonly recentlyVerified: boolean;
}

/**
 * Server-rendered HTML pages and their form posts. Mounted by src/http.ts for every path
 * not handled by /auth, /agent, /webhooks or /api. Owned by the UI module.
 */
export const handleUi = async (
  _request: Request,
  _env: Env,
  _context: UiContext,
): Promise<Response> => new Response("Not found", { status: 404 });
