/**
 * The apply journal: what a revision is changing and what is applied. A revision's apply is
 * staged in one transaction (secrets, domains, pending records and the ops that carry them
 * out). Op reports move ops forward; once every op of a resource has succeeded its pending
 * record is settled into `applied`, and once every op of the revision has, the revision is
 * complete. A failure cancels the revision's open ops and drops what was still pending.
 *
 * Ops: pending -> enqueued -> succeeded | failed | cancelled. A report can arrive before the
 * command id is recorded, so a pending op can finish without passing through enqueued.
 */
import type { AppliedResource } from "@clify/config";
import type { CommandReport } from "../../contracts.ts";
import type { Storage } from "../../lib/sql.ts";
import type { BackupStore } from "./backups.ts";
import type { ResourceRef, ResourceStates } from "./resources.ts";
import { type RevisionRecord, type Revisions, refusal } from "./revisions.ts";
import { type Row, atomic, num, optStr, rows, run, str } from "./schema.ts";

export interface AppliedRecord {
  readonly linkId: string;
  readonly environment: string;
  readonly resource: AppliedResource;
  readonly serverId: string;
  readonly groupId: string;
  readonly branch: string;
  /** Main container name, for database backups. */
  readonly container?: string;
  readonly revisionId: string;
}

export interface DomainRecord {
  readonly hostname: string;
  /** Path prefix of a path-routed template, "" for the whole host. */
  readonly path: string;
  readonly linkId: string;
  readonly environment: string;
  readonly resourceKey: string;
  readonly serverId: string;
  readonly hostPort: number;
}

export interface Connection {
  readonly host: string;
  readonly port: number;
  readonly internalUrl: string;
}

/** A command of the revision, in enqueue order. */
export interface StagedOp {
  readonly id: string;
  readonly resourceKey: string;
  readonly serverId: string;
  readonly tag: string;
  readonly groupId: string;
  /** Sealed command to enqueue when this one succeeds (a build's deploy). */
  readonly next: string | null;
  readonly commitSha: string;
}

export interface Stage {
  /** Sealed generated values, kept from now on. */
  readonly generated: ReadonlyArray<{ resourceKey: string; name: string; sealed: string }>;
  /** Database connections with a sealed `internalUrl`. */
  readonly connections: ReadonlyArray<{ resourceKey: string; connection: Connection }>;
  readonly domains: {
    readonly drop: ReadonlyArray<Pick<DomainRecord, "hostname" | "path">>;
    readonly put: ReadonlyArray<DomainRecord>;
  };
  /** Applied once the resource's ops succeed. */
  readonly deploy: ReadonlyArray<AppliedRecord>;
  /** Removed resources: forgotten once their ops succeed, with their secrets if the revision deletes data. */
  readonly remove: ReadonlyArray<string>;
  /** Old keys of renamed resources: forgotten once settled; secrets were copied to the new key. */
  readonly forget: ReadonlyArray<string>;
  readonly ops: ReadonlyArray<StagedOp>;
}

/** A command to cancel on a server. */
export interface Cancel {
  readonly serverId: string;
  readonly commandId: string;
}

export type ReportOutcome =
  /** The command is not an op of this server. */
  | { readonly _tag: "unknown" }
  /** Nothing follows: a repeated or late report, or one for a revision that ended. */
  | { readonly _tag: "ignored" }
  /** The op succeeded; settle the revision. */
  | { readonly _tag: "succeeded"; readonly revision: RevisionRecord }
  /** A build succeeded; its deploy is staged as `op` and must be enqueued, then settled. */
  | {
      readonly _tag: "chained";
      readonly revision: RevisionRecord;
      readonly op: StagedOp;
      /** Id of the op whose `next` this is: the purpose the command was sealed for. */
      readonly sealedBy: string;
    }
  /** The op failed and failed its revision; cancel these commands. */
  | {
      readonly _tag: "failed";
      readonly revision: RevisionRecord;
      readonly resourceKey: string;
      readonly cancel: ReadonlyArray<Cancel>;
    };

export interface ApplyJournal {
  /** Records the revision's apply. The revision must be applying. */
  stage(revision: Pick<RevisionRecord, "id" | "linkId" | "environment">, stage: Stage): void;
  /** Still waiting to be enqueued (not cancelled, not already reported). */
  isPending(opId: string): boolean;
  /** The server accepted the op's command. */
  enqueued(opId: string, commandId: string): void;
  record(serverId: string, report: CommandReport): ReportOutcome;
  /**
   * Applies the pending records whose ops are all done and completes the revision when every
   * op is. `backupsChanged` is true when backup schedules may have changed.
   */
  settle(revisionId: string): { readonly done: boolean; readonly backupsChanged: boolean };
  /**
   * Fails an applying revision: `failedOp` failed, other open ops are cancelled, pending
   * records are dropped. Undefined when the revision is not applying (it already ended).
   */
  fail(revisionId: string, error: string, failedOp?: string): ReadonlyArray<Cancel> | undefined;
  /** Gives a renamed resource the secrets of its old key, keeping values it already has. */
  inherit(
    to: ResourceRef,
    secrets: { generated: Readonly<Record<string, string>>; connection?: Connection },
  ): void;

  applied(scope?: { linkId: string; environment?: string }): AppliedRecord[];
  domains(): DomainRecord[];
  /** Sealed generated values by name. */
  generated(ref: ResourceRef): Record<string, string>;
  /** The connection with a sealed `internalUrl`. */
  connection(ref: ResourceRef): Connection | undefined;
  forgetLink(linkId: string): void;
}

type OpState = "pending" | "enqueued" | "succeeded" | "failed" | "cancelled";

interface OpRow extends StagedOp {
  readonly revisionId: string;
  readonly commandId: string | null;
  readonly state: OpState;
}

const WHERE = "WHERE link_id = ? AND environment = ? AND resource_key = ?";
const refOf = (r: ResourceRef) => [r.linkId, r.environment, r.resourceKey] as const;

const toOp = (r: Row): OpRow => ({
  id: str(r.id),
  revisionId: str(r.revision_id),
  resourceKey: str(r.resource_key),
  serverId: str(r.server_id),
  tag: str(r.tag),
  groupId: str(r.group_id),
  commandId: optStr(r.command_id) ?? null,
  state: str(r.state) as OpState,
  next: optStr(r.next) ?? null,
  commitSha: str(r.commit_sha),
});

const toApplied = (r: Row): AppliedRecord => {
  const container = optStr(r.container);
  return {
    linkId: str(r.link_id),
    environment: str(r.environment),
    resource: {
      key: str(r.resource_key),
      type: str(r.type) as AppliedResource["type"],
      fingerprint: str(r.fingerprint),
      spec: JSON.parse(str(r.spec)),
    },
    serverId: str(r.server_id),
    groupId: str(r.group_id),
    branch: str(r.branch),
    ...(container === undefined ? {} : { container }),
    revisionId: str(r.revision_id),
  };
};

const toDomain = (r: Row): DomainRecord => ({
  hostname: str(r.hostname),
  path: str(r.path),
  linkId: str(r.link_id),
  environment: str(r.environment),
  resourceKey: str(r.resource_key),
  serverId: str(r.server_id),
  hostPort: num(r.host_port),
});

/** An op that still has work: not succeeded, or succeeded with a deploy still to stage. */
const isOpen = (op: OpRow) => op.state !== "succeeded" || op.next !== null;
const isFinal = (op: OpRow) =>
  op.state === "succeeded" || op.state === "failed" || op.state === "cancelled";

export const makeApplyJournal = (
  storage: Storage,
  deps: {
    readonly revisions: Revisions;
    readonly backups: BackupStore;
    readonly states: ResourceStates;
    readonly now: () => number;
    readonly randomId: (prefix: string) => string;
  },
): ApplyJournal => {
  const { revisions, backups, states } = deps;

  const op = (id: string) => rows(storage, "SELECT * FROM ops WHERE id = ?", id).map(toOp)[0];
  const opsOf = (revisionId: string) =>
    rows(
      storage,
      "SELECT * FROM ops WHERE revision_id = ? ORDER BY created_at, rowid",
      revisionId,
    ).map(toOp);
  const setState = (id: string, state: OpState) =>
    run(storage, "UPDATE ops SET state = ? WHERE id = ?", state, id);
  const setCommand = (id: string, commandId: string) =>
    run(storage, "UPDATE ops SET command_id = ? WHERE id = ?", commandId, id);
  const insertOp = (revisionId: string, o: StagedOp) =>
    run(
      storage,
      `INSERT INTO ops (id, revision_id, resource_key, server_id, tag, group_id, command_id, state, next, commit_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', ?, ?, ?)`,
      o.id,
      revisionId,
      o.resourceKey,
      o.serverId,
      o.tag,
      o.groupId,
      o.next,
      o.commitSha,
      deps.now(),
    );

  const putGenerated = (ref: ResourceRef, name: string, sealed: string, replace: boolean) =>
    run(
      storage,
      `INSERT OR ${replace ? "REPLACE" : "IGNORE"} INTO generated (link_id, environment, resource_key, key, value) VALUES (?, ?, ?, ?, ?)`,
      ...refOf(ref),
      name,
      sealed,
    );
  const putConnection = (ref: ResourceRef, c: Connection, replace: boolean) =>
    run(
      storage,
      `INSERT OR ${replace ? "REPLACE" : "IGNORE"} INTO connections (link_id, environment, resource_key, host, port, internal_url) VALUES (?, ?, ?, ?, ?, ?)`,
      ...refOf(ref),
      c.host,
      c.port,
      c.internalUrl,
    );
  const putPending = (
    revisionId: string,
    resourceKey: string,
    action: "deploy" | "remove" | "forget",
    record: AppliedRecord | null,
  ) =>
    run(
      storage,
      "INSERT OR REPLACE INTO pending_applied (revision_id, resource_key, action, record) VALUES (?, ?, ?, ?)",
      revisionId,
      resourceKey,
      action,
      record === null ? null : JSON.stringify(record),
    );

  const fail = (revisionId: string, error: string, failedOp?: string) =>
    atomic(storage, () => {
      if (failedOp !== undefined) setState(failedOp, "failed");
      const revision = revisions.get(revisionId);
      if (!revision || refusal(revision, { _tag: "fail", error }) !== undefined) return undefined;
      revisions.transition(revisionId, { _tag: "fail", error });
      const cancel: Cancel[] = [];
      for (const o of opsOf(revisionId)) {
        if (o.state !== "pending" && o.state !== "enqueued") continue;
        setState(o.id, "cancelled");
        if (o.commandId) cancel.push({ serverId: o.serverId, commandId: o.commandId });
      }
      run(storage, "DELETE FROM pending_applied WHERE revision_id = ?", revisionId);
      return cancel;
    });

  return {
    stage: (revision, s) =>
      atomic(storage, () => {
        const scope = { linkId: revision.linkId, environment: revision.environment };
        for (const g of s.generated) {
          putGenerated({ ...scope, resourceKey: g.resourceKey }, g.name, g.sealed, true);
        }
        for (const c of s.connections) {
          putConnection({ ...scope, resourceKey: c.resourceKey }, c.connection, true);
        }
        for (const d of s.domains.drop) {
          run(storage, "DELETE FROM domains WHERE hostname = ? AND path = ?", d.hostname, d.path);
        }
        for (const d of s.domains.put) {
          run(
            storage,
            "INSERT OR REPLACE INTO domains (hostname, path, link_id, environment, resource_key, server_id, host_port) VALUES (?, ?, ?, ?, ?, ?, ?)",
            d.hostname,
            d.path,
            d.linkId,
            d.environment,
            d.resourceKey,
            d.serverId,
            d.hostPort,
          );
        }
        for (const record of s.deploy)
          putPending(revision.id, record.resource.key, "deploy", record);
        for (const key of s.remove) putPending(revision.id, key, "remove", null);
        for (const key of s.forget) putPending(revision.id, key, "forget", null);
        for (const o of s.ops) insertOp(revision.id, o);
      }),

    isPending: (opId) => op(opId)?.state === "pending",

    enqueued: (opId, commandId) =>
      atomic(storage, () => {
        setCommand(opId, commandId);
        // A fast report may already have finished the op, or a failure cancelled it.
        if (op(opId)?.state === "pending") setState(opId, "enqueued");
      }),

    record: (serverId, report) =>
      atomic(storage, (): ReportOutcome => {
        let found = rows(storage, "SELECT * FROM ops WHERE command_id = ?", report.commandId).map(
          toOp,
        )[0];
        if (!found && report.revisionId && report.groupId) {
          // The report arrived before the command id was recorded.
          found = rows(
            storage,
            "SELECT * FROM ops WHERE revision_id = ? AND group_id = ? AND tag = ? AND command_id IS NULL ORDER BY created_at LIMIT 1",
            report.revisionId,
            report.groupId,
            report.tag,
          ).map(toOp)[0];
          if (found) setCommand(found.id, report.commandId);
        }
        if (!found || found.serverId !== serverId) return { _tag: "unknown" };
        if (isFinal(found)) return { _tag: "ignored" };
        const revision = revisions.get(found.revisionId);
        if (!revision) return { _tag: "ignored" };
        const ref = {
          linkId: revision.linkId,
          environment: revision.environment,
          resourceKey: found.resourceKey,
        };
        const deploy = {
          commandId: report.commandId,
          commitSha: found.commitSha,
          finishedAt: report.finishedAt,
        };
        if (report.tag === "deploy") states.update(ref, { deploy: { ...deploy, ok: report.ok } });

        if (!report.ok) {
          setState(found.id, "failed");
          if (report.tag === "build") states.update(ref, { deploy: { ...deploy, ok: false } });
          if (revision.status !== "applying") return { _tag: "ignored" };
          const reason = report.error ? `${report.error.code}: ${report.error.message}` : "failed";
          const cancel = fail(
            revision.id,
            `${report.tag} of ${found.resourceKey} failed (${reason})`,
          ) as ReadonlyArray<Cancel>;
          return {
            _tag: "failed",
            revision: revisions.get(revision.id) as RevisionRecord,
            resourceKey: found.resourceKey,
            cancel,
          };
        }

        setState(found.id, "succeeded");
        if (found.next === null || revision.status !== "applying") {
          return { _tag: "succeeded", revision };
        }
        const deployOp: StagedOp = {
          id: deps.randomId("op"),
          resourceKey: found.resourceKey,
          serverId: found.serverId,
          tag: "deploy",
          groupId: found.groupId,
          next: found.next,
          commitSha: found.commitSha,
        };
        run(storage, "UPDATE ops SET next = NULL WHERE id = ?", found.id);
        insertOp(revision.id, { ...deployOp, next: null });
        return { _tag: "chained", revision, op: deployOp, sealedBy: found.id };
      }),

    settle: (revisionId) =>
      atomic(storage, () => {
        const revision = revisions.get(revisionId);
        if (!revision || revision.status !== "applying") {
          return { done: false, backupsChanged: false };
        }
        const ops = opsOf(revisionId);
        const pending = rows(
          storage,
          "SELECT * FROM pending_applied WHERE revision_id = ?",
          revisionId,
        );
        let backupsChanged = false;
        for (const p of pending) {
          const resourceKey = str(p.resource_key);
          if (ops.some((o) => o.resourceKey === resourceKey && isOpen(o))) continue;
          const action = str(p.action);
          const record = p.record === null ? null : (JSON.parse(str(p.record)) as AppliedRecord);
          const ref = { linkId: revision.linkId, environment: revision.environment, resourceKey };
          if (action === "deploy" && record) {
            run(
              storage,
              `INSERT OR REPLACE INTO applied (link_id, environment, resource_key, type, fingerprint, spec,
                 server_id, group_id, branch, container, revision_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              record.linkId,
              record.environment,
              record.resource.key,
              record.resource.type,
              record.resource.fingerprint,
              JSON.stringify(record.resource.spec),
              record.serverId,
              record.groupId,
              record.branch,
              record.container ?? null,
              record.revisionId,
            );
            backups.schedule(record);
          } else {
            run(storage, `DELETE FROM applied ${WHERE}`, ...refOf(ref));
            backups.unschedule(ref);
            // A re-created database must get a new password.
            if (action === "remove" && revision.deleteData) {
              run(storage, `DELETE FROM connections ${WHERE}`, ...refOf(ref));
              run(storage, `DELETE FROM generated ${WHERE}`, ...refOf(ref));
            }
          }
          run(
            storage,
            "DELETE FROM pending_applied WHERE revision_id = ? AND resource_key = ?",
            revisionId,
            resourceKey,
          );
          backupsChanged = true;
        }
        if (ops.some(isOpen)) return { done: false, backupsChanged };
        revisions.transition(revisionId, { _tag: "complete" });
        return { done: true, backupsChanged };
      }),

    fail,

    inherit: (to, secrets) =>
      atomic(storage, () => {
        for (const [name, sealed] of Object.entries(secrets.generated)) {
          putGenerated(to, name, sealed, false);
        }
        if (secrets.connection) putConnection(to, secrets.connection, false);
      }),

    applied: (scope) => {
      if (scope?.environment !== undefined) {
        return rows(
          storage,
          "SELECT * FROM applied WHERE link_id = ? AND environment = ? ORDER BY resource_key",
          scope.linkId,
          scope.environment,
        ).map(toApplied);
      }
      if (scope !== undefined) {
        return rows(
          storage,
          "SELECT * FROM applied WHERE link_id = ? ORDER BY environment, resource_key",
          scope.linkId,
        ).map(toApplied);
      }
      return rows(storage, "SELECT * FROM applied ORDER BY link_id, environment, resource_key").map(
        toApplied,
      );
    },

    domains: () => rows(storage, "SELECT * FROM domains ORDER BY hostname, path").map(toDomain),

    generated: (ref) =>
      Object.fromEntries(
        rows<{ key: string; value: string }>(
          storage,
          `SELECT key, value FROM generated ${WHERE}`,
          ...refOf(ref),
        ).map((r) => [r.key, r.value]),
      ),

    connection: (ref) =>
      rows(storage, `SELECT * FROM connections ${WHERE}`, ...refOf(ref)).map((r) => ({
        host: str(r.host),
        port: num(r.port),
        internalUrl: str(r.internal_url),
      }))[0],

    forgetLink: (linkId) => {
      run(storage, "DELETE FROM generated WHERE link_id = ?", linkId);
      run(storage, "DELETE FROM connections WHERE link_id = ?", linkId);
    },
  };
};
