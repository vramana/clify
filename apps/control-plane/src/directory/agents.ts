/**
 * Server agents: one-time enrollment tokens and the agent token each enrollment yields.
 *
 * Both tokens are stored as SHA-256 hashes only. An enrollment expires after
 * `ENROLLMENT_TTL_MS` and is single use. A server has at most one agent token: enrolling
 * again replaces it.
 */
import type { ServerId, TeamId } from "../contracts.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";
import type { Storage } from "../lib/sql.ts";

export const ENROLLMENT_TTL_MS = 60 * 60_000;

export interface Agents {
  enroll(teamId: TeamId, serverId: ServerId): Promise<{ token: string; expiresAt: number }>;
  /** Burns the enrollment token and issues the agent token. Null when unknown, used or expired. */
  redeem(
    token: string,
    hostname: string,
  ): Promise<{ teamId: TeamId; serverId: ServerId; agentToken: string } | null>;
  authenticate(agentToken: string): Promise<{ teamId: TeamId; serverId: ServerId } | null>;
  /** Removes the agent token and any pending enrollment of the server. */
  revoke(serverId: ServerId): void;
}

export const makeAgents = (storage: Storage, now: () => number): Agents => {
  const sql = storage.sql;
  return {
    enroll: async (teamId, serverId) => {
      const token = randomToken();
      const t = now();
      const expiresAt = t + ENROLLMENT_TTL_MS;
      sql.exec("DELETE FROM enrollments WHERE expires_at <= ?", t);
      sql.exec(
        "INSERT INTO enrollments (hash, team_id, server_id, expires_at) VALUES (?, ?, ?, ?)",
        await sha256Hex(token),
        teamId,
        serverId,
        expiresAt,
      );
      return { token, expiresAt };
    },

    redeem: async (token, hostname) => {
      const enrollmentHash = await sha256Hex(token);
      const agentToken = randomToken();
      const agentHash = await sha256Hex(agentToken);
      return storage.transactionSync(() => {
        const row = sql
          .exec<{ team_id: string; server_id: string; expires_at: number }>(
            "DELETE FROM enrollments WHERE hash = ? RETURNING team_id, server_id, expires_at",
            enrollmentHash,
          )
          .toArray()[0];
        if (!row || row.expires_at <= now()) return null;
        sql.exec(
          `INSERT OR REPLACE INTO agent_tokens (server_id, hash, team_id, hostname, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          row.server_id,
          agentHash,
          row.team_id,
          hostname,
          now(),
        );
        return { teamId: row.team_id, serverId: row.server_id, agentToken };
      });
    },

    authenticate: async (agentToken) => {
      const row = sql
        .exec<{ team_id: string; server_id: string }>(
          "SELECT team_id, server_id FROM agent_tokens WHERE hash = ?",
          await sha256Hex(agentToken),
        )
        .toArray()[0];
      return row ? { teamId: row.team_id, serverId: row.server_id } : null;
    },

    revoke: (serverId) => {
      sql.exec("DELETE FROM agent_tokens WHERE server_id = ?", serverId);
      sql.exec("DELETE FROM enrollments WHERE server_id = ?", serverId);
    },
  };
};
