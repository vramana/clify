/**
 * Heartbeat persistence throttling. Heartbeats arrive every `HEARTBEAT_SEC`; writing a row
 * for each would blow the free-tier write budget, so the latest values live on the socket
 * attachment and reach SQLite only when group states change or every 10 minutes.
 */
import type { GroupState } from "@clify/protocol";

export const HEARTBEAT_SEC = 60;
export const PERSIST_INTERVAL_MS = 10 * 60 * 1000;

/** FNV-1a over a canonical form of the groups, sorted by id. Short enough for the attachment. */
export const groupsSignature = (groups: ReadonlyArray<GroupState>): string => {
  const canonical = JSON.stringify(
    [...groups]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((g) => [
        g.id,
        g.revision,
        g.state,
        [...g.containers]
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
          .map((c) => [c.name, c.state, c.health]),
      ]),
  );
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${canonical.length.toString(36)}.${(hash >>> 0).toString(36)}`;
};

export const shouldPersist = (
  saved: { readonly savedAt?: number | undefined; readonly savedSig?: string | undefined },
  sig: string,
  now: number,
): boolean =>
  saved.savedAt === undefined ||
  saved.savedSig !== sig ||
  now - saved.savedAt >= PERSIST_INTERVAL_MS;
