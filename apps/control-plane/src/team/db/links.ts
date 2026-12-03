/** Repository links. Removing a link also drops every row other modules keep for it. */
import type { Link } from "../../contracts.ts";
import type { Storage } from "../../lib/sql.ts";
import { type Row, atomic, num, rows, run, str } from "./schema.ts";

export interface Links {
  list(): Link[];
  get(id: string): Link | undefined;
  forRepository(repository: string): Link[];
  add(link: Link): void;
  /** Deletes the link and, in the same transaction, its revisions, variables and state. */
  remove(id: string): void;
}

/** A module that keeps rows per link. */
export interface LinkScoped {
  forgetLink(linkId: string): void;
}

const toLink = (r: Row): Link => ({
  id: str(r.id),
  repository: str(r.repository),
  installationId: num(r.installation_id),
  path: str(r.path),
  defaultServerId: str(r.default_server_id),
  createdAt: num(r.created_at),
});

export const makeLinks = (storage: Storage, dependents: ReadonlyArray<LinkScoped>): Links => ({
  list: () => rows(storage, "SELECT * FROM links ORDER BY created_at, id").map(toLink),
  get: (id) => rows(storage, "SELECT * FROM links WHERE id = ?", id).map(toLink)[0],
  forRepository: (repository) =>
    rows(storage, "SELECT * FROM links WHERE repository = ? ORDER BY created_at", repository).map(
      toLink,
    ),
  add: (link) =>
    run(
      storage,
      "INSERT INTO links (id, repository, installation_id, path, default_server_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      link.id,
      link.repository,
      link.installationId,
      link.path,
      link.defaultServerId,
      link.createdAt,
    ),
  remove: (id) =>
    atomic(storage, () => {
      run(storage, "DELETE FROM links WHERE id = ?", id);
      for (const dependent of dependents) dependent.forgetLink(id);
    }),
});
