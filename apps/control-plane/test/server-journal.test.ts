import { beforeEach, describe, expect, test } from "bun:test";
import type { CommandTag } from "@clify/protocol";
import { migrate } from "../src/lib/sql.ts";
import {
  type Journal,
  KEEP_FINISHED,
  makeJournal,
  MAX_TAIL,
  QUEUED_MAX_AGE_MS,
} from "../src/server/journal.ts";
import { makeOutbox } from "../src/server/outbox.ts";
import { MIGRATIONS } from "../src/server/schema.ts";
import { makeMemory, type Outgoing } from "../src/server/services.ts";
import { memoryStorage } from "./sqlite.ts";

let now: number;
let journal: Journal;
let reports: () => Outgoing[];
let nextId: number;

beforeEach(() => {
  const storage = memoryStorage();
  migrate(storage, MIGRATIONS);
  const memory = makeMemory();
  const outbox = makeOutbox(storage, memory);
  now = 0;
  nextId = 0;
  journal = makeJournal(storage, { outbox, phases: memory.phases, now: () => now });
  reports = () =>
    storage.db
      .query("SELECT payload FROM outbox ORDER BY seq")
      .all()
      .map((r) => JSON.parse((r as { payload: string }).payload) as Outgoing);
});

const add = (tag: CommandTag, timeoutSec = 60, extra: { groupId?: string } = {}) => {
  const id = `c${++nextId}`;
  journal.enqueue({
    id,
    tag,
    groupId: extra.groupId,
    revisionId: undefined,
    payload: `sealed-${id}`,
    timeoutSec,
  });
  return id;
};
const claimIds = () => journal.claim().map((c) => c.id);
/** Claims and hands over everything sendable. */
const sendAll = () => {
  const ids = claimIds();
  for (const id of ids) journal.handOver(id, () => true);
  return ids;
};
const state = (id: string) => journal.get(id)?.state;
const succeed = (id: string, tail: string[] = []) =>
  journal.finish(id, { ok: true, tail, data: { _tag: "none" } });

describe("scheduling", () => {
  test("sends only the oldest serial command", () => {
    const a = add("build");
    add("deploy");
    expect(sendAll()).toEqual([a]);
  });

  test("waits while a serial command is in flight, then sends the next", () => {
    const a = add("build");
    const b = add("deploy");
    sendAll();
    journal.progress(a, "pulling");
    expect(claimIds()).toEqual([]);
    succeed(a);
    expect(claimIds()).toEqual([b]);
  });

  test("immediate commands bypass the queue", () => {
    add("build");
    sendAll();
    add("deploy");
    const c = add("logs");
    const d = add("health");
    const e = add("commandLog");
    expect(claimIds()).toEqual([c, d, e]);
  });

  test("an in-flight immediate command does not block serial ones", () => {
    add("logs");
    sendAll();
    const b = add("stop");
    expect(claimIds()).toEqual([b]);
  });

  test("a claim sets the deadline and carries the payload", () => {
    now = 1000;
    const a = add("build", 30);
    expect(journal.claim()).toEqual([{ id: a, deadlineMs: 31_000, payload: `sealed-${a}` }]);
    expect(journal.get(a)).toMatchObject({ state: "sent", startedAt: 1000 });
    expect(journal.queueLength()).toBe(0);
  });
});

describe("hand-over", () => {
  test("a failed send queues the command again", () => {
    const a = add("build");
    expect(claimIds()).toEqual([a]);
    journal.handOver(a, () => false);
    expect(journal.get(a)).toMatchObject({ state: "queued" });
    expect(journal.get(a)?.startedAt).toBeUndefined();
    expect(journal.claim()[0]?.payload).toBe(`sealed-${a}`);
  });

  test("the payload is dropped once sent", () => {
    const a = add("build");
    sendAll();
    expect(claimIds()).toEqual([]);
    // Re-queued after the agent had it: the next claim finds no payload.
    journal.handOver(a, () => false);
    expect(journal.claim()).toMatchObject([{ id: a, payload: null }]);
  });

  test("a command finished before hand-over is not sent", () => {
    const a = add("build");
    claimIds();
    journal.cancel(a, () => false);
    let called = false;
    journal.handOver(a, () => (called = true));
    expect(called).toBe(false);
    expect(state(a)).toBe("cancelled");
  });
});

describe("transitions", () => {
  test("progress on a queued command does nothing", () => {
    const a = add("build");
    journal.progress(a, "pulling");
    expect(journal.get(a)).toMatchObject({ state: "queued" });
    expect(journal.get(a)?.phase).toBeUndefined();
  });

  test("progress marks running once and keeps the latest phase", () => {
    const a = add("build");
    sendAll();
    journal.progress(a, "pulling");
    journal.progress(a, "building");
    expect(journal.get(a)).toMatchObject({ state: "running", phase: "building" });
    succeed(a);
    expect(journal.get(a)).toMatchObject({ state: "succeeded", phase: "building" });
    journal.progress(a, "late");
    expect(journal.get(a)).toMatchObject({ state: "succeeded", phase: "building" });
  });

  test("a command finishes once", () => {
    const a = add("build");
    expect(succeed(a)).toBe(true);
    expect(journal.finish(a, { ok: false, error: { code: "failed", message: "x" } })).toBe(false);
    expect(succeed("nope")).toBe(false);
    expect(state(a)).toBe("succeeded");
    expect(reports()).toHaveLength(1);
  });

  test("cancelled errors finish as cancelled, other errors as failed", () => {
    const a = add("build");
    const b = add("deploy");
    journal.finish(a, { ok: false, error: { code: "cancelled", message: "stop" } });
    journal.finish(b, { ok: false, error: { code: "timeout", message: "late" } });
    expect(journal.get(a)).toMatchObject({ state: "cancelled", error: { code: "cancelled" } });
    expect(journal.get(b)).toMatchObject({ state: "failed", error: { code: "timeout" } });
  });

  test("cancel: queued at once, in flight via the agent, finished not at all", () => {
    const a = add("build");
    const b = add("deploy");
    sendAll();
    expect(journal.cancel(b, () => true)).toBe(true);
    expect(state(b)).toBe("cancelled");
    expect(journal.cancel(a, () => true)).toBe(true);
    expect(state(a)).toBe("sent");
    expect(journal.cancel(a, () => false)).toBe(true);
    expect(state(a)).toBe("cancelled");
    let asked = false;
    expect(journal.cancel(a, () => (asked = true))).toBe(false);
    expect(asked).toBe(false);
  });
});

describe("reports", () => {
  test("finishing queues a report with the command context and a bounded tail", () => {
    now = 5;
    const a = add("build", 60, { groupId: "api" });
    now = 10;
    sendAll();
    now = 20;
    const tail = Array.from({ length: MAX_TAIL + 5 }, (_, i) => `line ${i}`);
    succeed(a, tail);
    const [report] = reports();
    expect(report).toMatchObject({
      kind: "finished",
      report: {
        commandId: a,
        tag: "build",
        groupId: "api",
        ok: true,
        startedAt: 10,
        finishedAt: 20,
      },
    });
    expect(report?.kind === "finished" && report.report.tail).toEqual(tail.slice(-MAX_TAIL));
    expect(journal.get(a)?.tail).toEqual(tail.slice(-MAX_TAIL));
  });

  test("an unsent command reports its creation time as start", () => {
    now = 7;
    const a = add("build");
    journal.cancel(a, () => true);
    expect(reports()).toMatchObject([{ report: { startedAt: 7, ok: false } }]);
  });

  test("only read-back commands keep their result data", () => {
    const logs = add("logs");
    const build = add("build");
    journal.finish(logs, { ok: true, tail: [], data: { _tag: "logs", lines: ["x"] } });
    succeed(build);
    expect(journal.get(logs)?.data).toEqual({ _tag: "logs", lines: ["x"] });
    expect(journal.get(build)?.data).toBeUndefined();
  });
});

describe("deadlines", () => {
  test("expire fails in-flight timeouts and stale queued commands", () => {
    const sent = add("build", 100);
    const logs = add("logs", 200);
    sendAll();
    const old = add("deploy");
    const late = add("health", 30);
    now = 100_000;
    expect(journal.expire()).toEqual([sent]);
    expect(journal.get(sent)).toMatchObject({
      state: "failed",
      error: { code: "timeout", message: "no result within 100s" },
    });
    expect(journal.get(late)).toMatchObject({
      state: "failed",
      error: { code: "timeout", message: "agent was not connected" },
    });
    expect(state(logs)).toBe("sent");
    expect(state(old)).toBe("queued");
    now = QUEUED_MAX_AGE_MS;
    expect(journal.expire()).toEqual([logs]);
    expect(state(old)).toBe("failed");
  });

  test("nextAlarm is the earliest deadline or queue expiry", () => {
    expect(journal.nextAlarm()).toBeNull();
    now = 5;
    add("deploy");
    expect(journal.nextAlarm()).toBe(5 + QUEUED_MAX_AGE_MS);
    add("logs", 10);
    expect(journal.nextAlarm()).toBe(5 + 10_000);
    sendAll();
    expect(journal.nextAlarm()).toBe(5 + 10_000);
  });
});

describe("reconcile", () => {
  test("in-flight commands the agent does not run are lost; unknown ones are orphans", () => {
    const a = add("build");
    const b = add("logs");
    sendAll();
    const q = add("deploy");
    expect(journal.reconcile([b, "ghost"])).toEqual(["ghost"]);
    expect(journal.get(a)).toMatchObject({
      state: "failed",
      error: { code: "failed", message: "agent restarted" },
    });
    expect(state(b)).toBe("sent");
    expect(state(q)).toBe("queued");
  });
});

describe("history", () => {
  test(`keeps the newest ${KEEP_FINISHED} finished commands and every active one`, () => {
    const active = add("build");
    const first = add("logs");
    succeed(first);
    for (let i = 0; i < KEEP_FINISHED; i++) succeed(add("logs"));
    expect(journal.get(first)).toBeNull();
    expect(state(active)).toBe("queued");
    expect(journal.list(KEEP_FINISHED + 100)).toHaveLength(KEEP_FINISHED);
  });

  test("list is newest first and clamps its limit", () => {
    const a = add("build");
    const b = add("deploy");
    expect(journal.list(10).map((r) => r.id)).toEqual([b, a]);
    expect(journal.list(0).map((r) => r.id)).toEqual([b]);
    expect(journal.list(1.5).map((r) => r.id)).toEqual([b, a]);
  });
});
