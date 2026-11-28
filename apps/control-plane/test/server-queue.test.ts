import { describe, expect, test } from "bun:test";
import type { GroupState } from "@clify/protocol";
import { groupsSignature, PERSIST_INTERVAL_MS, shouldPersist } from "../src/server/heartbeat.ts";
import {
  type ActiveRow,
  expired,
  nextAlarm,
  nextToSend,
  QUEUED_MAX_AGE_MS,
  reconcile,
} from "../src/server/queue.ts";

let seq = 0;
const row = (patch: Partial<ActiveRow> & Pick<ActiveRow, "tag">): ActiveRow => ({
  id: `c${++seq}`,
  seq,
  state: "queued",
  createdAt: 0,
  timeoutSec: 60,
  deadlineMs: null,
  ...patch,
});

describe("nextToSend", () => {
  test("sends only the oldest serial command", () => {
    const a = row({ tag: "build" });
    const b = row({ tag: "deploy" });
    expect(nextToSend([b, a]).map((r) => r.id)).toEqual([a.id]);
  });

  test("waits while a serial command is in flight", () => {
    const a = row({ tag: "build", state: "running", deadlineMs: 10 });
    const b = row({ tag: "deploy" });
    expect(nextToSend([a, b])).toEqual([]);
  });

  test("immediate commands bypass the queue", () => {
    const a = row({ tag: "build", state: "sent", deadlineMs: 10 });
    const b = row({ tag: "deploy" });
    const c = row({ tag: "logs" });
    const d = row({ tag: "health" });
    const e = row({ tag: "commandLog" });
    expect(nextToSend([a, b, c, d, e]).map((r) => r.id)).toEqual([c.id, d.id, e.id]);
  });

  test("an in-flight immediate command does not block serial ones", () => {
    const a = row({ tag: "logs", state: "sent", deadlineMs: 10 });
    const b = row({ tag: "stop" });
    expect(nextToSend([a, b]).map((r) => r.id)).toEqual([b.id]);
  });
});

describe("deadlines", () => {
  test("expired splits in-flight timeouts and stale queued commands", () => {
    const sent = row({ tag: "build", state: "sent", deadlineMs: 100 });
    const later = row({ tag: "logs", state: "sent", deadlineMs: 200 });
    const old = row({ tag: "deploy", createdAt: 0 });
    const logs = row({ tag: "logs", createdAt: 0, timeoutSec: 30 });
    const out = expired([sent, later, old, logs], 30_000);
    expect(out.timedOut.map((r) => r.id)).toEqual([sent.id, later.id]);
    expect(out.stale.map((r) => r.id)).toEqual([logs.id]);
    expect(expired([old], QUEUED_MAX_AGE_MS).stale.map((r) => r.id)).toEqual([old.id]);
  });

  test("nextAlarm is the earliest deadline or queue expiry", () => {
    expect(nextAlarm([])).toBeNull();
    const queued = row({ tag: "deploy", createdAt: 5 });
    expect(nextAlarm([queued])).toBe(5 + QUEUED_MAX_AGE_MS);
    const sent = row({ tag: "build", state: "sent", deadlineMs: 900 });
    const sent2 = row({ tag: "logs", state: "running", deadlineMs: 700 });
    expect(nextAlarm([queued, sent, sent2])).toBe(700);
  });
});

describe("reconcile", () => {
  test("in-flight commands the agent does not run are lost; unknown ones are orphans", () => {
    const a = row({ tag: "build", state: "sent", deadlineMs: 1 });
    const b = row({ tag: "logs", state: "running", deadlineMs: 1 });
    const q = row({ tag: "deploy" });
    const out = reconcile([a, b, q], [b.id, "ghost"]);
    expect(out.lost.map((r) => r.id)).toEqual([a.id]);
    expect(out.orphans).toEqual(["ghost"]);
  });
});

describe("heartbeat throttling", () => {
  const group = (state: GroupState["state"]): GroupState => ({
    id: "api",
    revision: "r1",
    state,
    containers: [{ name: "app", state: "running", health: "healthy" }],
  });

  test("signature ignores order and changes with state", () => {
    const g2: GroupState = { ...group("running"), id: "db" };
    expect(groupsSignature([group("running"), g2])).toBe(groupsSignature([g2, group("running")]));
    expect(groupsSignature([group("running")])).not.toBe(groupsSignature([group("degraded")]));
  });

  test("persists on first beat, on change, and every interval", () => {
    const sig = groupsSignature([group("running")]);
    expect(shouldPersist({}, sig, 0)).toBe(true);
    expect(shouldPersist({ savedAt: 0, savedSig: sig }, sig, 60_000)).toBe(false);
    expect(shouldPersist({ savedAt: 0, savedSig: "x" }, sig, 60_000)).toBe(true);
    expect(shouldPersist({ savedAt: 0, savedSig: sig }, sig, PERSIST_INTERVAL_MS)).toBe(true);
  });
});
