/**
 * Team API tokens. The token value is returned once and stored as a SHA-256 hash.
 *
 * `last_used_at` is written at most once per `API_TOKEN_TOUCH_MS`, so a busy token does not
 * write on every request.
 */
import type { Principal, Scope, TeamId } from "../contracts.ts";
import { randomId, randomToken, sha256Hex } from "../lib/crypto.ts";
import type { Storage } from "../lib/sql.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const API_TOKEN_TOUCH_MS = MINUTE;

export interface ApiTokenInfo {
  readonly id: string;
  readonly name: string;
  readonly scopes: ReadonlyArray<Scope>;
  readonly createdAt: number;
  readonly lastUsedAt?: number;
  readonly expiresAt?: number;
}

export interface ApiTokens {
  /** Throws on a name outside 1-64 characters, unknown scopes or `expiresInDays` outside 1-3650. */
  issue(input: {
    readonly teamId: TeamId;
    readonly name: string;
    readonly scopes: ReadonlyArray<Scope>;
    readonly expiresInDays: number | null;
  }): Promise<{ id: string; token: string }>;
  /** The token's principal, or null when unknown or expired. Records the use. */
  authenticate(token: string): Promise<Extract<Principal, { kind: "token" }> | null>;
  /** The team's tokens, oldest first. */
  list(teamId: TeamId): ApiTokenInfo[];
  revoke(teamId: TeamId, tokenId: string): void;
}

type ApiTokenRow = {
  id: string;
  team_id: string;
  name: string;
  scopes: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
};

const SCOPES: ReadonlySet<string> = new Set<Scope>(["read", "write", "deploy"]);

const parseScopes = (json: string): Scope[] =>
  (JSON.parse(json) as string[]).filter((s): s is Scope => SCOPES.has(s));

export const makeApiTokens = (storage: Storage, now: () => number): ApiTokens => {
  const sql = storage.sql;
  return {
    issue: async ({ teamId, name, scopes, expiresInDays }) => {
      const trimmed = name.trim();
      if (trimmed.length === 0 || trimmed.length > 64) {
        throw new Error("name must be 1-64 characters");
      }
      if (scopes.length === 0 || scopes.some((s) => !SCOPES.has(s))) {
        throw new Error("invalid scopes");
      }
      if (
        expiresInDays !== null &&
        (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650)
      ) {
        throw new Error("expiresInDays must be between 1 and 3650");
      }
      const id = randomId("tok");
      const token = `clify_${randomToken()}`;
      const t = now();
      sql.exec(
        `INSERT INTO api_tokens (id, hash, team_id, name, scopes, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        await sha256Hex(token),
        teamId,
        trimmed,
        JSON.stringify([...new Set(scopes)]),
        t,
        expiresInDays === null ? null : t + expiresInDays * DAY,
      );
      return { id, token };
    },

    authenticate: async (token) => {
      const row = sql
        .exec<ApiTokenRow>("SELECT * FROM api_tokens WHERE hash = ?", await sha256Hex(token))
        .toArray()[0];
      const t = now();
      if (!row || (row.expires_at !== null && row.expires_at <= t)) return null;
      if (row.last_used_at === null || t - row.last_used_at > API_TOKEN_TOUCH_MS) {
        sql.exec("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", t, row.id);
      }
      return {
        kind: "token",
        tokenId: row.id,
        teamId: row.team_id,
        scopes: parseScopes(row.scopes),
      };
    },

    list: (teamId) =>
      sql
        .exec<ApiTokenRow>("SELECT * FROM api_tokens WHERE team_id = ? ORDER BY created_at", teamId)
        .toArray()
        .map((row) => ({
          id: row.id,
          name: row.name,
          scopes: parseScopes(row.scopes),
          createdAt: row.created_at,
          ...(row.last_used_at === null ? {} : { lastUsedAt: row.last_used_at }),
          ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
        })),

    revoke: (teamId, tokenId) => {
      sql.exec("DELETE FROM api_tokens WHERE id = ? AND team_id = ?", tokenId, teamId);
    },
  };
};
