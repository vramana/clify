/**
 * Database backup schedules. One DO alarm, set to the earliest due backup; no other timers.
 */
import type { DatabaseResource } from "@clify/config";
import type { Command } from "@clify/protocol";
import { Effect } from "effect";
import type { CommandReport } from "../contracts.ts";
import { KV, alert, asName, type TeamEffect } from "./common.ts";
import { nextRun, parseCron } from "./cron.ts";
import { Runtime, Servers, TeamContext, rpc, teamError } from "./services.ts";
import { s3Target } from "./settings.ts";
import type { AppliedRecord, BackupRecord } from "./store.ts";

const BACKUP_TIMEOUT_SEC = 3600;
/** Retry delay when a backup could not be enqueued (server RPC error). */
const RETRY_MS = 5 * 60 * 1000;

export const validateFrequency = (frequency: string): string | null => {
  try {
    parseCron(frequency);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};

export const rescheduleAlarm: TeamEffect<void> = Effect.gen(function* () {
  const { store, setAlarm } = yield* TeamContext;
  const next = store.earliestBackup();
  yield* rpc("set alarm", () => setAlarm(next));
});

/** Replaces the schedules of one database after its deploy was applied. */
export const syncBackups = (record: AppliedRecord) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const spec = record.resource.spec;
    const rows: BackupRecord[] = [];
    if (spec.type === "postgresql" || spec.type === "redis") {
      spec.backups.forEach((backup, idx) => {
        const at = nextRun(backup.frequency, runtime.now());
        if (at === null) return;
        rows.push({
          linkId: record.linkId,
          environment: record.environment,
          resourceKey: record.resource.key,
          idx,
          frequency: backup.frequency,
          s3Storage: backup.s3Storage,
          nextRunAt: at,
        });
      });
    }
    store.replaceBackups(record.linkId, record.environment, record.resource.key, rows);
  });

export const objectKeyFor = (groupId: string, type: "postgresql" | "redis", at: number): string =>
  `clify/${groupId}/${new Date(at).toISOString()}.${type === "postgresql" ? "sql" : "rdb"}.age`;

const runBackup = (backup: BackupRecord) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const servers = yield* Servers;
    const record = store
      .applied(backup.linkId, backup.environment)
      .find((r) => r.resource.key === backup.resourceKey);
    if (!record) return;
    const spec = record.resource.spec as DatabaseResource;
    const agePublicKey = store.get(KV.backupKey);
    if (agePublicKey === undefined) {
      return yield* teamError(
        `backup of ${backup.resourceKey} (${backup.environment}) skipped: the team has no backup public key`,
      );
    }
    const destination = yield* s3Target(backup.s3Storage);
    const objectKey = objectKeyFor(record.groupId, spec.type, runtime.now());
    const command: Command = {
      _tag: "backup",
      groupId: asName(record.groupId),
      container: asName(record.container ?? "db"),
      engine: spec.type,
      ...(spec.type === "postgresql"
        ? { database: spec.credentials.database, user: spec.credentials.user }
        : {}),
      destination,
      objectKey,
      agePublicKey,
    };
    const { commandId } = yield* rpc("enqueue backup", () =>
      servers.get(record.serverId).enqueue({
        command,
        groupId: record.groupId,
        timeoutSec: BACKUP_TIMEOUT_SEC,
      }),
    );
    store.insertBackupRun({
      commandId,
      linkId: backup.linkId,
      environment: backup.environment,
      resourceKey: backup.resourceKey,
      objectKey,
      createdAt: runtime.now(),
    });
  });

/** Alarm handler: enqueue every due backup, then move each schedule forward. */
export const onAlarm: TeamEffect<void> = Effect.gen(function* () {
  const { store } = yield* TeamContext;
  const runtime = yield* Runtime;
  const now = runtime.now();
  for (const backup of store.backups()) {
    if (backup.nextRunAt > now) continue;
    const result = yield* Effect.result(runBackup(backup));
    let next = nextRun(backup.frequency, now) ?? now + 365 * 24 * 60 * 60 * 1000;
    if (result._tag === "Failure") {
      yield* alert(result.failure.message);
      if (result.failure.message.startsWith("enqueue backup")) next = now + RETRY_MS;
    }
    store.setBackupNextRun(backup, next);
  }
  yield* rescheduleAlarm;
});

export const onBackupFinished = (report: CommandReport) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const run = store.backupRun(report.commandId);
    if (!run) return;
    const objectKey = report.data._tag === "backup" ? report.data.objectKey : run.objectKey;
    store.setBackup(run.linkId, run.environment, run.resourceKey, {
      ok: report.ok,
      at: report.finishedAt,
      ...(report.ok ? { objectKey } : {}),
    });
    store.deleteBackupRun(report.commandId);
    if (!report.ok) {
      yield* alert(
        `Backup of ${run.resourceKey} (${run.environment}) failed: ${report.error?.code ?? "failed"}`,
      );
    }
  });
