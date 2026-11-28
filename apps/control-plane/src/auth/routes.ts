/** /auth/* endpoints, see docs/auth-api.md. */
import { Result } from "effect";
import type { RouterDeps } from "../api/deps.ts";
import { json, jsonError, readJson } from "../api/respond.ts";
import type { Outcome } from "../directory/directory.ts";
import { clearSessionCookie, sessionCookie } from "./cookies.ts";
import {
  AssertionVerifyBody,
  EmptyBody,
  RecoverBody,
  RegisterOptionsBody,
  RegisterVerifyBody,
} from "./schemas.ts";

const failure = (outcome: Extract<Outcome, { ok: false }>) =>
  jsonError(outcome.status, outcome.error);

const withSession = (body: unknown, sessionToken: string | undefined) =>
  json(body, 200, sessionToken ? { "Set-Cookie": sessionCookie(sessionToken) } : {});

export const handleAuth = async (
  request: Request,
  deps: RouterDeps,
  path: string,
  sessionToken: string | undefined,
): Promise<Response> => {
  if (request.method !== "POST") return jsonError(405, "method not allowed");
  const { directory } = deps;

  switch (path) {
    case "/auth/register/options": {
      const body = await readJson(request, RegisterOptionsBody);
      if (Result.isFailure(body)) return jsonError(400, body.failure);
      const outcome = await directory.registerOptions({
        ...body.success,
        ...(sessionToken ? { sessionToken } : {}),
      });
      if (!outcome.ok) return failure(outcome);
      return json({ challengeId: outcome.challengeId, publicKey: outcome.publicKey });
    }
    case "/auth/register/verify": {
      const body = await readJson(request, RegisterVerifyBody);
      if (Result.isFailure(body)) return jsonError(400, body.failure);
      const outcome = await directory.registerVerify({
        ...body.success,
        ...(sessionToken ? { sessionToken } : {}),
      });
      if (!outcome.ok) return failure(outcome);
      return withSession(
        outcome.recoveryCodes ? { ok: true, recoveryCodes: outcome.recoveryCodes } : { ok: true },
        outcome.sessionToken,
      );
    }
    case "/auth/login/options": {
      const body = await readJson(request, EmptyBody);
      if (Result.isFailure(body)) return jsonError(400, body.failure);
      return json(await directory.loginOptions());
    }
    case "/auth/login/verify": {
      const body = await readJson(request, AssertionVerifyBody);
      if (Result.isFailure(body)) return jsonError(400, body.failure);
      const outcome = await directory.loginVerify(body.success);
      if (!outcome.ok) return failure(outcome);
      return withSession({ ok: true }, outcome.sessionToken);
    }
    case "/auth/recover": {
      const body = await readJson(request, RecoverBody);
      if (Result.isFailure(body)) return jsonError(400, body.failure);
      const outcome = await directory.recover(body.success.code);
      if (!outcome.ok) return failure(outcome);
      return withSession({ ok: true }, outcome.sessionToken);
    }
    case "/auth/logout": {
      if (sessionToken) await directory.logout(sessionToken);
      return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
    }
    case "/auth/reauth/options": {
      if (!sessionToken) return jsonError(401, "not signed in");
      const body = await readJson(request, EmptyBody);
      if (Result.isFailure(body)) return jsonError(400, body.failure);
      const outcome = await directory.reauthOptions({ sessionToken });
      if (!outcome.ok) return failure(outcome);
      return json({ challengeId: outcome.challengeId, publicKey: outcome.publicKey });
    }
    case "/auth/reauth/verify": {
      if (!sessionToken) return jsonError(401, "not signed in");
      const body = await readJson(request, AssertionVerifyBody);
      if (Result.isFailure(body)) return jsonError(400, body.failure);
      const outcome = await directory.reauthVerify({ ...body.success, sessionToken });
      if (!outcome.ok) return failure(outcome);
      return json({ ok: true });
    }
    default:
      return jsonError(404, "not found");
  }
};
