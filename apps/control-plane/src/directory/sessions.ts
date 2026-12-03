/**
 * Browser sessions and WebAuthn challenges: the short-lived state of the /auth flows.
 *
 * Session tokens are stored as SHA-256 hashes only. Expired rows are pruned on every issue.
 * Challenges are single use: consuming one deletes it, whether or not verification succeeds.
 */
import type { UserId } from "../contracts.ts";
import { randomId, randomToken, sha256Hex } from "../lib/crypto.ts";
import type { Storage } from "../lib/sql.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const SESSION_TTL_MS = 30 * DAY;
export const CHALLENGE_TTL_MS = 5 * MINUTE;
export const REAUTH_TTL_MS = 5 * MINUTE;

export interface Session {
  /** Opaque, stable id of the session (not the token). */
  readonly id: string;
  readonly userId: UserId;
  /** Re-authenticated with a passkey in the last `REAUTH_TTL_MS`. */
  readonly recentlyVerified: boolean;
}

/** A session token whose row is not written yet. */
export interface NewSession {
  readonly token: string;
  /** Writes the session. Synchronous, so it can join the caller's transaction. */
  open(userId: UserId): void;
}

export type ChallengePurpose = "register" | "login" | "reauth";

/** What a challenge was issued for. Stored as JSON: keep the field names stable. */
export type ChallengeContext =
  | { readonly kind: "setup"; readonly name: string; readonly handle: string }
  | {
      readonly kind: "invite";
      readonly name: string;
      readonly handle: string;
      /** `InviteKey` from `Teams.checkInvite`. */
      readonly inviteHash: string;
    }
  | { readonly kind: "passkey"; readonly userId: UserId }
  | { readonly kind: "login" }
  | { readonly kind: "reauth"; readonly userId: UserId; readonly sessionHash: string };

export interface Sessions {
  mint(): Promise<NewSession>;
  /** The live session for a token, or undefined when unknown or expired. */
  resolve(token: string): Promise<Session | undefined>;
  /** Marks the session as re-authenticated for `REAUTH_TTL_MS`. */
  markVerified(sessionId: string): void;
  revoke(token: string): Promise<void>;

  issueChallenge(
    purpose: ChallengePurpose,
    context: ChallengeContext,
  ): { readonly id: string; readonly challenge: string };
  /** Deletes the challenge. Undefined when unknown, expired or issued for another purpose. */
  consumeChallenge(
    id: string,
    purpose: ChallengePurpose,
  ): { readonly challenge: string; readonly context: ChallengeContext } | undefined;
}

export const makeSessions = (storage: Storage, now: () => number): Sessions => {
  const sql = storage.sql;

  return {
    mint: async () => {
      const token = randomToken();
      const hash = await sha256Hex(token);
      return {
        token,
        open: (userId) => {
          const t = now();
          sql.exec("DELETE FROM sessions WHERE expires_at <= ?", t);
          sql.exec(
            "INSERT INTO sessions (hash, user_id, created_at, expires_at, verified_until) VALUES (?, ?, ?, ?, ?)",
            hash,
            userId,
            t,
            t + SESSION_TTL_MS,
            0,
          );
        },
      };
    },

    resolve: async (token) => {
      const hash = await sha256Hex(token);
      const t = now();
      const row = sql
        .exec<{ hash: string; user_id: string; verified_until: number }>(
          "SELECT hash, user_id, verified_until FROM sessions WHERE hash = ? AND expires_at > ?",
          hash,
          t,
        )
        .toArray()[0];
      return row && { id: row.hash, userId: row.user_id, recentlyVerified: row.verified_until > t };
    },

    markVerified: (sessionId) => {
      sql.exec(
        "UPDATE sessions SET verified_until = ? WHERE hash = ?",
        now() + REAUTH_TTL_MS,
        sessionId,
      );
    },

    revoke: async (token) => {
      sql.exec("DELETE FROM sessions WHERE hash = ?", await sha256Hex(token));
    },

    issueChallenge: (purpose, context) => {
      const t = now();
      sql.exec("DELETE FROM challenges WHERE expires_at <= ?", t);
      const id = randomId("ch");
      const challenge = randomToken();
      sql.exec(
        "INSERT INTO challenges (id, challenge, purpose, context, expires_at) VALUES (?, ?, ?, ?, ?)",
        id,
        challenge,
        purpose,
        JSON.stringify(context),
        t + CHALLENGE_TTL_MS,
      );
      return { id, challenge };
    },

    consumeChallenge: (id, purpose) => {
      const row = sql
        .exec<{ challenge: string; purpose: string; context: string; expires_at: number }>(
          "DELETE FROM challenges WHERE id = ? RETURNING challenge, purpose, context, expires_at",
          id,
        )
        .toArray()[0];
      if (!row || row.purpose !== purpose || row.expires_at <= now()) return undefined;
      return { challenge: row.challenge, context: JSON.parse(row.context) as ChallengeContext };
    },
  };
};
