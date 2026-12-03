/** The team's servers and their Cloudflare tunnels. */
import type { Storage } from "../../lib/sql.ts";
import { type Row, num, optStr, rows, run, str } from "./schema.ts";

export interface ServerRecord {
  readonly id: string;
  readonly name: string;
  readonly tunnelId?: string;
  readonly createdAt: number;
}

export interface ServerList {
  list(): ServerRecord[];
  get(id: string): ServerRecord | undefined;
  byName(name: string): ServerRecord | undefined;
  add(server: ServerRecord): void;
  remove(id: string): void;
}

const toServer = (r: Row): ServerRecord => {
  const tunnelId = optStr(r.tunnel_id);
  return {
    id: str(r.id),
    name: str(r.name),
    ...(tunnelId === undefined ? {} : { tunnelId }),
    createdAt: num(r.created_at),
  };
};

export const makeServerList = (storage: Storage): ServerList => ({
  list: () => rows(storage, "SELECT * FROM servers ORDER BY created_at, id").map(toServer),
  get: (id) => rows(storage, "SELECT * FROM servers WHERE id = ?", id).map(toServer)[0],
  byName: (name) => rows(storage, "SELECT * FROM servers WHERE name = ?", name).map(toServer)[0],
  add: (server) =>
    run(
      storage,
      "INSERT INTO servers (id, name, tunnel_id, created_at) VALUES (?, ?, ?, ?)",
      server.id,
      server.name,
      server.tunnelId ?? null,
      server.createdAt,
    ),
  remove: (id) => run(storage, "DELETE FROM servers WHERE id = ?", id),
});
