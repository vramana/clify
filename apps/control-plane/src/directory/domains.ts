/**
 * Domain claims: each hostname belongs to at most one team. Hostnames are compared
 * case-insensitively and without a trailing dot.
 */
import type { TeamId } from "../contracts.ts";
import type { Storage } from "../lib/sql.ts";

export interface Domains {
  /** All or nothing: when another team holds any of `hostnames`, claims none and returns those. */
  claim(teamId: TeamId, hostnames: ReadonlyArray<string>): { conflicts: string[] };
  /** Releases the hostnames this team holds; others are left alone. */
  release(teamId: TeamId, hostnames: ReadonlyArray<string>): void;
}

const normalizeHostname = (hostname: string) => hostname.trim().toLowerCase().replace(/\.$/, "");

export const makeDomains = (storage: Storage, now: () => number): Domains => {
  const sql = storage.sql;
  return {
    claim: (teamId, hostnames) => {
      const wanted = [...new Set(hostnames.map(normalizeHostname))];
      return storage.transactionSync(() => {
        const conflicts = wanted.filter((hostname) => {
          const owner = sql
            .exec<{ team_id: string }>(
              "SELECT team_id FROM domain_claims WHERE hostname = ?",
              hostname,
            )
            .toArray()[0];
          return owner !== undefined && owner.team_id !== teamId;
        });
        if (conflicts.length > 0) return { conflicts };
        for (const hostname of wanted) {
          sql.exec(
            "INSERT OR IGNORE INTO domain_claims (hostname, team_id, created_at) VALUES (?, ?, ?)",
            hostname,
            teamId,
            now(),
          );
        }
        return { conflicts: [] };
      });
    },

    release: (teamId, hostnames) => {
      for (const hostname of hostnames) {
        sql.exec(
          "DELETE FROM domain_claims WHERE hostname = ? AND team_id = ?",
          normalizeHostname(hostname),
          teamId,
        );
      }
    },
  };
};
