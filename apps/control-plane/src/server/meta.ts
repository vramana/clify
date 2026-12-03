/**
 * Server identity, revocation and the last state the agent reported, kept as rows of the
 * `meta` table. Callers see typed fields; the key strings and their encoding stay here.
 */
import type { GroupState, Metrics } from "@clify/protocol";
import type { Storage } from "../lib/sql.ts";

export interface ServerMeta {
  readonly teamId: string | undefined;
  readonly serverId: string | undefined;
  readonly name: string | undefined;
  /** Set by `revoke()`; refuses agent connections until cleared. */
  readonly revoked: boolean;
  readonly hostname: string | undefined;
  readonly agentVersion: string | undefined;
  readonly policyHash: string | undefined;
  readonly os: string | undefined;
  readonly kernel: string | undefined;
  readonly podmanVersion: string | undefined;
  readonly lastSeenAt: number | undefined;
  readonly metrics: Metrics | undefined;
  readonly groups: ReadonlyArray<GroupState> | undefined;
}

/** Fields to write. An absent or undefined field is left as it is. */
export type MetaPatch = Partial<ServerMeta>;

export interface Meta {
  readonly read: () => ServerMeta;
  /** Writes all fields of the patch in one transaction. */
  readonly update: (patch: MetaPatch) => void;
}

/** Stored text of a field, or null to delete its row. */
const encode = (key: keyof ServerMeta, value: unknown): string | null => {
  switch (key) {
    case "revoked":
      return value ? "1" : null;
    case "lastSeenAt":
    case "metrics":
    case "groups":
      return JSON.stringify(value);
    default:
      return value as string;
  }
};

export const makeMeta = (storage: Storage): Meta => ({
  read: () => {
    const rows = new Map(
      storage.sql
        .exec<{ key: string; value: string }>("SELECT key, value FROM meta")
        .toArray()
        .map((r) => [r.key, r.value]),
    );
    const json = <T>(key: keyof ServerMeta): T | undefined => {
      const value = rows.get(key);
      return value === undefined ? undefined : (JSON.parse(value) as T);
    };
    return {
      teamId: rows.get("teamId"),
      serverId: rows.get("serverId"),
      name: rows.get("name"),
      revoked: Boolean(rows.get("revoked")),
      hostname: rows.get("hostname"),
      agentVersion: rows.get("agentVersion"),
      policyHash: rows.get("policyHash"),
      os: rows.get("os"),
      kernel: rows.get("kernel"),
      podmanVersion: rows.get("podmanVersion"),
      lastSeenAt: json<number>("lastSeenAt"),
      metrics: json<Metrics>("metrics"),
      groups: json<ReadonlyArray<GroupState>>("groups"),
    };
  },
  update: (patch) =>
    storage.transactionSync(() => {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        const text = encode(key as keyof ServerMeta, value);
        if (text === null) {
          storage.sql.exec("DELETE FROM meta WHERE key = ?", key);
        } else {
          storage.sql.exec(
            "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            key,
            text,
          );
        }
      }
    }),
});
