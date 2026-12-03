import { describe, expect, test } from "bun:test";
import { objectKeyFor, onAlarm } from "../src/team/backups.ts";
import { nextRun, parseCron } from "../src/team/cron.ts";
import { onPush } from "../src/team/plan.ts";
import * as settings from "../src/team/settings.ts";
import * as team from "../src/team/team.ts";
import { configFile, makeHarness, postgres, report } from "./team-harness.ts";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe("cron nextRun", () => {
  test("aliases", () => {
    const from = at("2026-11-28T12:34:56Z");
    expect(iso(nextRun("hourly", from))).toBe("2026-11-28T13:00:00.000Z");
    expect(iso(nextRun("daily", from))).toBe("2026-11-29T00:00:00.000Z");
    // 2026-11-28 is a Saturday.
    expect(iso(nextRun("weekly", from))).toBe("2026-11-29T00:00:00.000Z");
  });

  test("is strictly after the given time", () => {
    expect(iso(nextRun("0 0 * * *", at("2026-11-29T00:00:00Z")))).toBe("2026-11-30T00:00:00.000Z");
    expect(iso(nextRun("* * * * *", at("2026-11-29T00:00:30Z")))).toBe("2026-11-29T00:01:00.000Z");
  });

  test("steps, ranges and lists", () => {
    const from = at("2026-11-28T12:34:00Z");
    expect(iso(nextRun("*/15 * * * *", from))).toBe("2026-11-28T12:45:00.000Z");
    expect(iso(nextRun("5,50 9-17 * * *", from))).toBe("2026-11-28T12:50:00.000Z");
    expect(iso(nextRun("30 2 * * 1-5", from))).toBe("2026-11-30T02:30:00.000Z");
    expect(iso(nextRun("0 3 1 * *", from))).toBe("2026-12-01T03:00:00.000Z");
    expect(iso(nextRun("0 0 1 1 *", from))).toBe("2027-01-01T00:00:00.000Z");
    expect(iso(nextRun("10/20 * * * *", from))).toBe("2026-11-28T12:50:00.000Z");
  });

  test("day of month OR day of week when both are set; 7 is Sunday", () => {
    const from = at("2026-11-28T12:00:00Z");
    expect(iso(nextRun("0 0 15 * 0", from))).toBe("2026-11-29T00:00:00.000Z");
    expect(iso(nextRun("0 0 * * 7", from))).toBe("2026-11-29T00:00:00.000Z");
  });

  test("leap day and impossible dates", () => {
    expect(iso(nextRun("0 0 29 2 *", at("2026-03-01T00:00:00Z")))).toBe("2028-02-29T00:00:00.000Z");
    expect(nextRun("0 0 30 2 *", at("2026-03-01T00:00:00Z"))).toBeNull();
  });

  test("invalid expressions", () => {
    expect(() => parseCron("* * * *")).toThrow("5 fields");
    expect(() => parseCron("60 * * * *")).toThrow("out of range");
    expect(() => parseCron("a * * * *")).toThrow("invalid");
  });
});

describe("backups", () => {
  const setup = async () => {
    const h = await makeHarness();
    await h.run(team.init({ teamId: "t_1", name: "Acme" }));
    h.db.servers.add({ id: "srv_a", name: "web-1", tunnelId: "tun-a", createdAt: 0 });
    h.db.links.add({
      id: "lnk_bbbbbbbb000000000000",
      repository: "acme/api",
      installationId: 7,
      path: "coolify.json",
      defaultServerId: "srv_a",
      createdAt: 0,
    });
    await h.run(
      settings.setS3Storage({
        name: "r2",
        endpoint: "https://r2.example.com",
        region: "auto",
        bucket: "backups",
        accessKeyId: "AKIA",
        secretAccessKey: "s3-secret",
        pathStyle: true,
      }),
    );
    await h.run(settings.setAlertWebhook("https://hooks.example.com/x"));
    h.github.putFile(
      "acme/api",
      "1".repeat(40),
      "coolify.json",
      configFile({
        db: postgres("db", {
          backups: [
            { frequency: "daily", s3Storage: "r2", retention: 7 },
            { frequency: "0 */6 * * *", s3Storage: "r2", retention: 0 },
          ],
        }),
      }),
    );
    await h.run(
      onPush({
        installationId: 7,
        repository: "acme/api",
        branch: "main",
        after: "1".repeat(40),
        before: "0",
        deleted: false,
      }),
    );
    const deploy = h.server("srv_a").queue.shift()!;
    await h.run(team.onCommandFinished("srv_a", report(deploy, true)));
    return h;
  };

  test("schedules are stored when the database is applied and the alarm is the earliest", async () => {
    const h = await setup();
    expect(h.db.backups.list().map((b) => iso(b.nextRunAt))).toEqual([
      "2026-11-28T18:00:00.000Z",
      "2026-11-29T00:00:00.000Z",
    ]);
    expect(h.alarms.at(-1)).toBe(at("2026-11-28T18:00:00Z"));
  });

  test("without a backup key the alarm alerts instead of backing up", async () => {
    const h = await setup();
    h.clock.now = at("2026-11-28T18:00:00Z");
    await h.run(onAlarm);
    expect(h.server("srv_a").queue).toHaveLength(0);
    expect(h.alerts[0]).toContain("no backup public key");
    expect(h.alarms.at(-1)).toBe(at("2026-11-29T00:00:00Z"));
  });

  test("alarm enqueues due backups, reschedules, and stores the result", async () => {
    const h = await setup();
    const key = "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p";
    await h.run(settings.setBackupPublicKey(key));
    h.clock.now = at("2026-11-28T18:00:00Z");
    await h.run(onAlarm);
    const queued = h.server("srv_a").queue;
    expect(queued).toHaveLength(1);
    expect(queued[0]!.command).toEqual({
      _tag: "backup",
      groupId: "db-production" as never,
      container: "db" as never,
      engine: "postgresql",
      database: "app",
      user: "app",
      destination: {
        endpoint: "https://r2.example.com",
        region: "auto",
        bucket: "backups",
        accessKeyId: "AKIA",
        secretAccessKey: "s3-secret",
        pathStyle: true,
      },
      objectKey: "clify/db-production/2026-11-28T18:00:00.000Z.sql.age",
      agePublicKey: key,
    });
    expect(h.db.backups.list().map((b) => iso(b.nextRunAt))).toEqual([
      "2026-11-29T00:00:00.000Z",
      "2026-11-29T00:00:00.000Z",
    ]);
    expect(h.alarms.at(-1)).toBe(at("2026-11-29T00:00:00Z"));

    await h.run(
      team.onCommandFinished(
        "srv_a",
        report(queued[0]!, true, {
          data: {
            _tag: "backup",
            objectKey: "clify/db-production/x.sql.age",
            sizeBytes: 1,
            sha256: "",
          },
          finishedAt: 42,
        }),
      ),
    );
    const status = await h.run(team.status);
    expect(status.resources[0]!.lastBackup).toEqual({
      ok: true,
      at: 42,
      objectKey: "clify/db-production/x.sql.age",
    });
  });

  test("object keys", () => {
    expect(objectKeyFor("cache-prod", "redis", at("2026-01-02T03:04:05Z"))).toBe(
      "clify/cache-prod/2026-01-02T03:04:05.000Z.rdb.age",
    );
  });
});
