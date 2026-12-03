/**
 * Revisions and their status machine. A revision opens as `planning`, or as
 * `awaiting_approval` when it has missing variables or destructive changes, and supersedes
 * older waiting revisions of its environment. Every later change is an event; an event that
 * is not valid in the current status is refused with a TeamError.
 *
 *   event       from                           to
 *   hold        awaiting_approval              awaiting_approval  (records missing variables)
 *   apply       planning, awaiting_approval    applying  (not destructive, nothing missing)
 *   approve     awaiting_approval              applying  (nothing missing)
 *   reject      awaiting_approval              rejected
 *   supersede   planning, awaiting_approval    superseded
 *   fail        applying                       failed
 *   complete    applying                       applied
 */
import type { ResolvedEnvironment } from "@clify/config";
import type { ChangeSummary, RevisionStatus, RevisionSummary, UserId } from "../../contracts.ts";
import type { Storage } from "../../lib/sql.ts";
import { teamError } from "../services.ts";
import { type Row, atomic, num, optStr, rows, run, str } from "./schema.ts";

export interface RevisionRecord {
  readonly id: string;
  readonly seq: number;
  readonly linkId: string;
  readonly environment: string;
  /** Repository and branch whose push (or replan) produced the revision. */
  readonly repository: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly status: RevisionStatus;
  readonly changes: ReadonlyArray<ChangeSummary>;
  readonly destructive: boolean;
  readonly resolved: ResolvedEnvironment;
  /** Applications rebuilt because their source got the push, even without a config change. */
  readonly rebuild: ReadonlyArray<string>;
  /** `<resourceKey>.<VAR>` names without a value. Non-empty holds the revision. */
  readonly missing: ReadonlyArray<string>;
  readonly error?: string;
  readonly deleteData: boolean;
  readonly createdAt: number;
}

export type RevisionDraft = Pick<
  RevisionRecord,
  | "linkId"
  | "repository"
  | "branch"
  | "commitSha"
  | "changes"
  | "destructive"
  | "resolved"
  | "rebuild"
  | "missing"
>;

export type RevisionEvent =
  /** Records the missing variables of a waiting revision (empty releases it). */
  | { readonly _tag: "hold"; readonly missing: ReadonlyArray<string> }
  /** Starts applying a revision that needs no approval. */
  | { readonly _tag: "apply" }
  /** Starts applying a waiting revision on a user's decision. */
  | { readonly _tag: "approve"; readonly by: UserId; readonly deleteData: boolean }
  | { readonly _tag: "reject"; readonly by: UserId }
  | { readonly _tag: "supersede" }
  | { readonly _tag: "fail"; readonly error: string }
  | { readonly _tag: "complete" };

export interface Revisions {
  /** Inserts the revision in its initial status and supersedes older waiting ones. */
  open(draft: RevisionDraft): RevisionRecord;
  /** Records a push whose config file could not be read; supersedes nothing. */
  openFailed(
    source: Pick<RevisionRecord, "linkId" | "repository" | "branch" | "commitSha">,
    error: string,
  ): RevisionRecord;
  /** Applies the event. Throws a TeamError when the event is not valid now. */
  transition(id: string, event: RevisionEvent): RevisionRecord;
  get(id: string): RevisionRecord | undefined;
  /** Newest first. */
  list(limit: number): RevisionRecord[];
  /** Oldest first. */
  withStatus(status: RevisionStatus): RevisionRecord[];
  latest(linkId: string, environment: string): RevisionRecord | undefined;
  latestPerEnvironment(): RevisionRecord[];
  forgetLink(linkId: string): void;
}

const TARGET: Record<RevisionEvent["_tag"], RevisionStatus> = {
  hold: "awaiting_approval",
  apply: "applying",
  approve: "applying",
  reject: "rejected",
  supersede: "superseded",
  fail: "failed",
  complete: "applied",
};

const FROM: Record<RevisionEvent["_tag"], ReadonlyArray<RevisionStatus>> = {
  hold: ["awaiting_approval"],
  apply: ["planning", "awaiting_approval"],
  approve: ["awaiting_approval"],
  reject: ["awaiting_approval"],
  supersede: ["planning", "awaiting_approval"],
  fail: ["applying"],
  complete: ["applying"],
};

const label = (status: RevisionStatus) => status.replace("_", " ");

export const missingMessage = (missing: ReadonlyArray<string>) =>
  `Missing required variables: ${missing.join(", ")}. Set them in the variables page; the plan applies once they are set.`;

/** Why `event` is not valid for `revision` now, or undefined when it is. */
export const refusal = (
  revision: Pick<RevisionRecord, "status" | "destructive" | "missing">,
  event: RevisionEvent,
): string | undefined => {
  const from = FROM[event._tag];
  if (!from.includes(revision.status)) {
    return `revision is ${label(revision.status)}, not ${from.map(label).join(" or ")}`;
  }
  if ((event._tag === "apply" || event._tag === "approve") && revision.missing.length > 0) {
    return missingMessage(revision.missing);
  }
  if (event._tag === "apply" && revision.destructive) {
    return "revision has destructive changes and needs an approval";
  }
  return undefined;
};

const toRevision = (r: Row): RevisionRecord => {
  const error = optStr(r.error);
  return {
    id: str(r.id),
    seq: num(r.seq),
    linkId: str(r.link_id),
    environment: str(r.environment),
    repository: str(r.repository),
    branch: str(r.branch),
    commitSha: str(r.commit_sha),
    status: str(r.status) as RevisionStatus,
    changes: JSON.parse(str(r.changes)),
    destructive: num(r.destructive) === 1,
    resolved: JSON.parse(str(r.resolved)),
    rebuild: JSON.parse(str(r.rebuild)),
    missing: JSON.parse(str(r.missing)),
    ...(error === undefined ? {} : { error }),
    deleteData: num(r.delete_data) === 1,
    createdAt: num(r.created_at),
  };
};

export const makeRevisions = (
  storage: Storage,
  clock: { readonly now: () => number; readonly randomId: (prefix: string) => string },
): Revisions => {
  const get = (id: string) =>
    rows(storage, "SELECT * FROM revisions WHERE id = ?", id).map(toRevision)[0];

  const insert = (rev: Omit<RevisionRecord, "id" | "seq" | "createdAt">): RevisionRecord => {
    const id = clock.randomId("rev");
    const now = clock.now();
    const seq =
      (rows<{ n: number | null }>(storage, "SELECT MAX(seq) AS n FROM revisions")[0]?.n ?? 0) + 1;
    run(
      storage,
      `INSERT INTO revisions (id, seq, link_id, environment, repository, branch, commit_sha, status,
         changes, destructive, resolved, rebuild, missing, error, delete_data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      seq,
      rev.linkId,
      rev.environment,
      rev.repository,
      rev.branch,
      rev.commitSha,
      rev.status,
      JSON.stringify(rev.changes),
      rev.destructive ? 1 : 0,
      JSON.stringify(rev.resolved),
      JSON.stringify(rev.rebuild),
      JSON.stringify(rev.missing),
      rev.error ?? null,
      rev.deleteData ? 1 : 0,
      now,
      now,
    );
    return { ...rev, id, seq, createdAt: now };
  };

  const set = (id: string, column: string, value: string | number | null) =>
    run(storage, `UPDATE revisions SET ${column} = ? WHERE id = ?`, value, id);

  return {
    open: (draft) =>
      atomic(storage, () => {
        const waiting = draft.missing.length > 0 || draft.destructive;
        const rev = insert({
          ...draft,
          environment: draft.resolved.name,
          status: waiting ? "awaiting_approval" : "planning",
          ...(draft.missing.length > 0 ? { error: missingMessage(draft.missing) } : {}),
          deleteData: false,
        });
        run(
          storage,
          `UPDATE revisions SET status = 'superseded', updated_at = ?
           WHERE link_id = ? AND environment = ? AND id != ? AND status IN ('planning', 'awaiting_approval')`,
          rev.createdAt,
          rev.linkId,
          rev.environment,
          rev.id,
        );
        return rev;
      }),

    openFailed: (source, error) =>
      insert({
        ...source,
        environment: source.branch,
        status: "failed",
        changes: [],
        destructive: false,
        resolved: { name: source.branch, branch: source.branch, resources: {}, moved: [] },
        rebuild: [],
        missing: [],
        error,
        deleteData: false,
      }),

    transition: (id, event) =>
      atomic(storage, () => {
        const revision = get(id);
        if (!revision) throw teamError("unknown revision");
        const refused = refusal(revision, event);
        if (refused !== undefined) throw teamError(refused);
        set(id, "status", TARGET[event._tag]);
        switch (event._tag) {
          case "hold":
            set(id, "missing", JSON.stringify(event.missing));
            set(id, "error", event.missing.length > 0 ? missingMessage(event.missing) : null);
            break;
          case "apply":
            set(id, "error", null);
            break;
          case "approve":
            set(id, "error", null);
            set(id, "delete_data", event.deleteData ? 1 : 0);
            set(id, "decided_by", event.by);
            break;
          case "reject":
            set(id, "decided_by", event.by);
            break;
          case "fail":
            set(id, "error", event.error);
            break;
        }
        set(id, "updated_at", clock.now());
        return get(id) as RevisionRecord;
      }),

    get,
    list: (limit) =>
      rows(storage, "SELECT * FROM revisions ORDER BY seq DESC LIMIT ?", limit).map(toRevision),
    withStatus: (status) =>
      rows(storage, "SELECT * FROM revisions WHERE status = ? ORDER BY seq", status).map(
        toRevision,
      ),
    latest: (linkId, environment) =>
      rows(
        storage,
        "SELECT * FROM revisions WHERE link_id = ? AND environment = ? ORDER BY seq DESC LIMIT 1",
        linkId,
        environment,
      ).map(toRevision)[0],
    latestPerEnvironment: () =>
      rows(
        storage,
        `SELECT * FROM revisions r WHERE seq = (
           SELECT MAX(seq) FROM revisions s WHERE s.link_id = r.link_id AND s.environment = r.environment)`,
      ).map(toRevision),
    forgetLink: (linkId) => run(storage, "DELETE FROM revisions WHERE link_id = ?", linkId),
  };
};

export const toRevisionSummary = (r: RevisionRecord): RevisionSummary => ({
  id: r.id,
  linkId: r.linkId,
  environment: r.environment,
  commitSha: r.commitSha,
  status: r.status,
  changes: r.changes,
  ...(r.error === undefined ? {} : { error: r.error }),
  createdAt: r.createdAt,
});
