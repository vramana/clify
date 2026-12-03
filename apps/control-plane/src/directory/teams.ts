/**
 * Teams, their members and invites.
 *
 * Invariants: a team always keeps at least one owner; invite tokens are stored as SHA-256
 * hashes, expire after `INVITE_TTL_MS` and are single use.
 */
import type { Role, TeamId, UserId } from "../contracts.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";
import type { Storage } from "../lib/sql.ts";

const DAY = 24 * 60 * 60_000;
export const INVITE_TTL_MS = 7 * DAY;

/** Identifies a live invite between `checkInvite` and `redeemInvite` without its token. */
export type InviteKey = string;

export interface Teams {
  /** Creates the team with `ownerId` as its owner. Synchronous, so it can join a transaction. */
  create(input: { readonly id: TeamId; readonly name: string; readonly ownerId: UserId }): void;
  /** The user's teams, oldest membership first. */
  ofUser(userId: UserId): Array<{ teamId: TeamId; name: string; role: Role }>;
  /** Members of the team, oldest first. */
  members(teamId: TeamId): Array<{ userId: UserId; name: string; role: Role; createdAt: number }>;
  /** Throws when `userId` is the last owner. */
  removeMember(teamId: TeamId, userId: UserId): void;

  issueInvite(teamId: TeamId, role: Role): Promise<{ token: string; expiresAt: number }>;
  /** Undefined when the invite is unknown, used or expired. */
  checkInvite(token: string): Promise<InviteKey | undefined>;
  /**
   * Burns the invite and adds `userId` to its team. Undefined when the invite is gone or
   * expired. Synchronous, so it can join the transaction that creates the user.
   */
  redeemInvite(key: InviteKey, userId: UserId): { teamId: TeamId; role: Role } | undefined;
}

const isRole = (value: string): value is Role => value === "owner" || value === "member";

export const makeTeams = (storage: Storage, now: () => number): Teams => {
  const sql = storage.sql;

  const join = (teamId: string, userId: string, role: Role) =>
    sql.exec(
      "INSERT OR IGNORE INTO memberships (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
      teamId,
      userId,
      role,
      now(),
    );

  return {
    create: ({ id, name, ownerId }) => {
      sql.exec("INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)", id, name, now());
      join(id, ownerId, "owner");
    },

    ofUser: (userId) =>
      sql
        .exec<{ team_id: string; name: string; role: string }>(
          `SELECT m.team_id, t.name, m.role FROM memberships m JOIN teams t ON t.id = m.team_id
           WHERE m.user_id = ? ORDER BY m.created_at, m.rowid`,
          userId,
        )
        .toArray()
        .flatMap((m) =>
          isRole(m.role) ? [{ teamId: m.team_id, name: m.name, role: m.role }] : [],
        ),

    members: (teamId) =>
      sql
        .exec<{ user_id: string; name: string; role: string; created_at: number }>(
          `SELECT m.user_id, u.name, m.role, m.created_at FROM memberships m
           JOIN users u ON u.id = m.user_id WHERE m.team_id = ? ORDER BY m.created_at, m.rowid`,
          teamId,
        )
        .toArray()
        .flatMap((m) =>
          isRole(m.role)
            ? [{ userId: m.user_id, name: m.name, role: m.role, createdAt: m.created_at }]
            : [],
        ),

    removeMember: (teamId, userId) => {
      storage.transactionSync(() => {
        const owners = sql
          .exec<{ user_id: string }>(
            "SELECT user_id FROM memberships WHERE team_id = ? AND role = 'owner'",
            teamId,
          )
          .toArray();
        if (owners.length === 1 && owners[0]!.user_id === userId) {
          throw new Error("cannot remove the last owner of a team");
        }
        sql.exec("DELETE FROM memberships WHERE team_id = ? AND user_id = ?", teamId, userId);
      });
    },

    issueInvite: async (teamId, role) => {
      const token = randomToken();
      const t = now();
      const expiresAt = t + INVITE_TTL_MS;
      sql.exec("DELETE FROM invites WHERE expires_at <= ?", t);
      sql.exec(
        "INSERT INTO invites (hash, team_id, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        await sha256Hex(token),
        teamId,
        role,
        t,
        expiresAt,
      );
      return { token, expiresAt };
    },

    checkInvite: async (token) => {
      const hash = await sha256Hex(token);
      const live = sql
        .exec("SELECT hash FROM invites WHERE hash = ? AND expires_at > ?", hash, now())
        .toArray();
      return live.length > 0 ? hash : undefined;
    },

    redeemInvite: (key, userId) => {
      const invite = sql
        .exec<{ team_id: string; role: string; expires_at: number }>(
          "DELETE FROM invites WHERE hash = ? RETURNING team_id, role, expires_at",
          key,
        )
        .toArray()[0];
      if (!invite || invite.expires_at <= now() || !isRole(invite.role)) return undefined;
      join(invite.team_id, userId, invite.role);
      return { teamId: invite.team_id, role: invite.role };
    },
  };
};
