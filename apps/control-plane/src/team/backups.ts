/**
 * Database backup schedules. One DO alarm, set to the earliest due backup; no other timers.
 */
import type { DatabaseResource } from "@clify/config";
import type { Command } from "@clify/protocol";
import { Effect } from "effect";
import type { CommandReport } from "../contracts.ts";
import { alert, asName, type TeamEffect } from "./common.ts";
import { nextRun, parseCron } from "./cron.ts";
import type { BackupSchedule } from "./db/index.ts";
import { Runtime, Servers, TeamContext, rpc, teamError } from "./services.ts";
import { s3Target } from "./settings.ts";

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
  const { db, setAlarm } = yield* TeamContext;
  const next = db.backups.earliest();
  yield* rpc("set alarm", () => setAlarm(next));
});

export const objectKeyFor = (groupId: string, type: "postgresql" | "redis", at: number): string =>
  `clify/${groupId}/${new Date(at).toISOString()}.${type === "postgresql" ? "sql" : "rdb"}.age`;

const runBackup = (backup: BackupSchedule) =>
  Effect.gen(function* () {
    const { db } = yield* TeamContext;
    const runtime = yield* Runtime;
    const servers = yield* Servers;
    const record = db.journal
      .applied({ linkId: backup.linkId, environment: backup.environment })
      .find((r) => r.resource.key === backup.resourceKey);
    if (!record) return;
    const spec = record.resource.spec as DatabaseResource;
    const agePublicKey = db.settings.read().backupPublicKey;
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
    db.backups.started(commandId, {
      linkId: backup.linkId,
      environment: backup.environment,
      resourceKey: backup.resourceKey,
      objectKey,
    });
  });

/** Alarm handler: enqueue every due backup, then move each schedule forward. */
export const onAlarm: TeamEffect<void> = Effect.gen(function* () {
  const { db } = yield* TeamContext;
  const runtime = yield* Runtime;
  const now = runtime.now();
  for (const backup of db.backups.list()) {
    if (backup.nextRunAt > now) continue;
    const result = yield* Effect.result(runBackup(backup));
    let next = nextRun(backup.frequency, now) ?? now + 365 * 24 * 60 * 60 * 1000;
    if (result._tag === "Failure") {
      yield* alert(result.failure.message);
      if (result.failure.message.startsWith("enqueue backup")) next = now + RETRY_MS;
    }
    db.backups.reschedule(backup, next);
  }
  yield* rescheduleAlarm;
});

export const onBackupFinished = (report: CommandReport) =>
  Effect.gen(function* () {
    const { db } = yield* TeamContext;
    const run = db.backups.finished(report);
    if (!run) return;
    if (!report.ok) {
      yield* alert(
        `Backup of ${run.resourceKey} (${run.environment}) failed: ${report.error?.code ?? "failed"}`,
      );
    }
  });
