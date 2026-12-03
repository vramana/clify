/** Database backup schedules and the backup commands in flight. */
import type { CommandReport } from "../../contracts.ts";
import type { Storage } from "../../lib/sql.ts";
import { nextRun } from "../cron.ts";
import type { AppliedRecord } from "./journal.ts";
import type { ResourceRef, ResourceStates } from "./resources.ts";
import { type Row, atomic, num, rows, run, str } from "./schema.ts";

export interface BackupSchedule extends ResourceRef {
  /** Position in the resource's `backups` list. */
  readonly idx: number;
  readonly frequency: string;
  readonly s3Storage: string;
  readonly nextRunAt: number;
}

export interface BackupRun extends ResourceRef {
  readonly objectKey: string;
}

export interface BackupStore {
  /** Earliest first. */
  list(): BackupSchedule[];
  /** Earliest next run of any schedule, or null without schedules. */
  earliest(): number | null;
  /** Replaces the schedules of a resource with the ones of its applied spec. */
  schedule(record: AppliedRecord): void;
  unschedule(ref: ResourceRef): void;
  reschedule(schedule: BackupSchedule, nextRunAt: number): void;
  /** Remembers an enqueued backup command until its report arrives. */
  started(commandId: string, run: BackupRun): void;
  /** Records the report on the resource's state. Undefined when the command is not a backup run. */
  finished(report: CommandReport): BackupRun | undefined;
  forgetLink(linkId: string): void;
}

const WHERE = "WHERE link_id = ? AND environment = ? AND resource_key = ?";

const toSchedule = (r: Row): BackupSchedule => ({
  linkId: str(r.link_id),
  environment: str(r.environment),
  resourceKey: str(r.resource_key),
  idx: num(r.idx),
  frequency: str(r.frequency),
  s3Storage: str(r.s3_storage),
  nextRunAt: num(r.next_run_at),
});

export const makeBackupStore = (
  storage: Storage,
  states: ResourceStates,
  now: () => number,
): BackupStore => {
  const unschedule = (ref: ResourceRef) =>
    run(storage, `DELETE FROM backups ${WHERE}`, ref.linkId, ref.environment, ref.resourceKey);

  return {
    list: () => rows(storage, "SELECT * FROM backups ORDER BY next_run_at").map(toSchedule),

    earliest: () =>
      rows<{ n: number | null }>(storage, "SELECT MIN(next_run_at) AS n FROM backups")[0]?.n ??
      null,

    schedule: (record) =>
      atomic(storage, () => {
        const ref = {
          linkId: record.linkId,
          environment: record.environment,
          resourceKey: record.resource.key,
        };
        unschedule(ref);
        const spec = record.resource.spec;
        if (spec.type !== "postgresql" && spec.type !== "redis") return;
        spec.backups.forEach((backup, idx) => {
          const at = nextRun(backup.frequency, now());
          if (at === null) return;
          run(
            storage,
            "INSERT INTO backups (link_id, environment, resource_key, idx, frequency, s3_storage, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ref.linkId,
            ref.environment,
            ref.resourceKey,
            idx,
            backup.frequency,
            backup.s3Storage,
            at,
          );
        });
      }),

    unschedule,

    reschedule: (b, nextRunAt) =>
      run(
        storage,
        `UPDATE backups SET next_run_at = ? ${WHERE} AND idx = ?`,
        nextRunAt,
        b.linkId,
        b.environment,
        b.resourceKey,
        b.idx,
      ),

    started: (commandId, r) =>
      run(
        storage,
        "INSERT OR REPLACE INTO backup_runs (command_id, link_id, environment, resource_key, object_key, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        commandId,
        r.linkId,
        r.environment,
        r.resourceKey,
        r.objectKey,
        now(),
      ),

    finished: (report) =>
      atomic(storage, () => {
        const r = rows(
          storage,
          "SELECT * FROM backup_runs WHERE command_id = ?",
          report.commandId,
        )[0];
        if (!r) return undefined;
        const backupRun: BackupRun = {
          linkId: str(r.link_id),
          environment: str(r.environment),
          resourceKey: str(r.resource_key),
          objectKey: str(r.object_key),
        };
        const objectKey =
          report.data._tag === "backup" ? report.data.objectKey : backupRun.objectKey;
        states.update(backupRun, {
          backup: { ok: report.ok, at: report.finishedAt, ...(report.ok ? { objectKey } : {}) },
        });
        run(storage, "DELETE FROM backup_runs WHERE command_id = ?", report.commandId);
        return backupRun;
      }),

    forgetLink: (linkId) => run(storage, "DELETE FROM backups WHERE link_id = ?", linkId),
  };
};
