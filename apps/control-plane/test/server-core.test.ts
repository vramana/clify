import { beforeEach, describe, expect, test } from "bun:test";
import type { Command } from "@clify/protocol";
import * as Core from "../src/server/core.ts";
import { PERSIST_INTERVAL_MS } from "../src/server/heartbeat.ts";
import { PORT_RANGE } from "../src/server/ports.ts";
import { QUEUED_MAX_AGE_MS } from "../src/server/journal.ts";
import { fixture, frame, type Harness, makeHarness, T0 } from "./server-harness.ts";

const command = (name: string): Command =>
  (JSON.parse(fixture(`server.command.${name}`)) as { command: Command }).command;

let h: Harness;

const say = (text: string | ArrayBuffer) => h.run(Core.onMessage(text));
const hello = (running: string[] = []) => say(frame("agent.hello", { running }));
const enqueue = (name: string, timeoutSec = 600, extra: Record<string, string> = {}) =>
  h.run(Core.enqueue({ command: command(name), timeoutSec, ...extra })).then((r) => r.commandId);
const result = (id: string, name = "agent.result.build", patch: Record<string, unknown> = {}) =>
  say(frame(name, { id, ...patch }));
const record = (id: string) => h.run(Core.command(id));
/** A fired alarm is cleared by the runtime before the handler runs. */
const fireAlarm = () => {
  h.alarm = null;
  return h.run(Core.onAlarm());
};

beforeEach(async () => {
  h = await makeHarness();
  await h.run(Core.init({ teamId: "t_1", serverId: "srv_01", name: "vps" }));
});

const online = async () => {
  h.connect();
  await hello();
};

describe("hello", () => {
  test("stores agent info, welcomes, and reports online", async () => {
    await online();
    const welcome = h.frames()[0];
    expect(welcome).toEqual({ v: 1, type: "welcome", serverId: "srv_01", heartbeatSec: 60 });
    const status = await h.run(Core.status());
    expect(status).toMatchObject({
      serverId: "srv_01",
      teamId: "t_1",
      name: "vps",
      online: true,
      hostname: "vps-1",
      agentVersion: "0.1.0",
      queueLength: 0,
    });
    expect(h.delivered).toEqual([
      {
        kind: "online",
        info: {
          hostname: "vps-1",
          agentVersion: "0.1.0",
          policyHash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
        },
      },
    ]);
  });

  test("commands wait for hello, then go out in order", async () => {
    const build = await enqueue("build");
    await enqueue("deploy");
    h.connect();
    expect(h.sent).toEqual([]);
    await hello();
    expect(h.commandsSent().map((f) => f.id)).toEqual([build]);
  });

  test("reconcile fails lost commands and cancels orphans", async () => {
    await online();
    const build = await enqueue("build");
    const logs = await enqueue("logs");
    const deploy = await enqueue("deploy");
    h.connect();
    h.clearSent();
    await hello([logs, "cmd_ghost"]);

    expect(await record(build)).toMatchObject({
      state: "failed",
      error: { code: "failed", message: "agent restarted" },
    });
    expect((await record(logs))?.state).toBe("sent");
    const frames = h.frames();
    expect(frames).toContainEqual({ v: 1, type: "cancel", id: "cmd_ghost" });
    expect(h.commandsSent().map((f) => f.id)).toEqual([deploy]);
    expect(h.finished().map((r) => [r.commandId, r.ok])).toEqual([[build, false]]);
  });
});

describe("queue", () => {
  beforeEach(online);

  test("serial commands run one at a time; immediate ones bypass", async () => {
    h.clearSent();
    const build = await enqueue("build", 900, { groupId: "api-production", revisionId: "rev_1" });
    const deploy = await enqueue("deploy");
    const stop = await enqueue("stop");
    const health = await enqueue("health", 30);
    expect(h.commandsSent().map((f) => f.id)).toEqual([build, health]);
    expect(h.commandsSent()[0]?.deadlineMs).toBe(T0 + 900_000);
    expect((await h.run(Core.status())).queueLength).toBe(2);

    await result(build);
    expect(h.commandsSent().map((f) => f.id)).toEqual([build, health, deploy]);
    await result(deploy, "agent.result.failed");
    expect(h.commandsSent().map((f) => f.id)).toEqual([build, health, deploy, stop]);

    const [report] = h.finished();
    expect(report).toMatchObject({
      commandId: build,
      tag: "build",
      groupId: "api-production",
      revisionId: "rev_1",
      ok: true,
      data: { _tag: "build", image: "localhost/clify/api-production:3f2c1a9" },
      tail: ["STEP 9/9: CMD node server.js", "COMMIT localhost/clify/api-production:3f2c1a9"],
      startedAt: T0,
      finishedAt: T0,
    });
    expect(await record(deploy)).toMatchObject({
      state: "failed",
      error: { code: "policy_denied" },
    });
  });

  test("read-back commands keep their result data; others do not", async () => {
    await online();
    const log = await enqueue("command-log", 30);
    const build = await enqueue("build");
    await result(log, "agent.result.logs");
    await result(build);
    expect((await record(log))?.data).toEqual({ _tag: "logs", lines: ["listening on :3000"] });
    expect((await record(build))?.data).toBeUndefined();
  });

  test("the sent frame carries the decoded command", async () => {
    h.clearSent();
    await enqueue("deploy");
    expect(h.commandsSent()[0]?.command).toEqual(command("deploy"));
  });

  test("payloads are encrypted at rest and dropped once sent", async () => {
    h.disconnect();
    const id = await enqueue("build");
    const { payload } = h.storage.db.query("SELECT payload FROM commands WHERE id = ?").get(id) as {
      payload: string;
    };
    expect(payload.startsWith("v1.")).toBe(true);
    expect(payload).not.toContain("ghs_");
    expect(payload).not.toContain("tarball");
    h.connect();
    await hello();
    expect(h.storage.db.query("SELECT payload FROM commands WHERE id = ?").get(id)).toEqual({
      payload: null,
    });
  });

  test("progress marks running once and keeps the phase in memory", async () => {
    const id = await enqueue("build");
    await say(frame("agent.progress", { id, phase: "pulling" }));
    expect(await record(id)).toMatchObject({ state: "running", phase: "pulling" });
    h.resetWrites();
    await say(frame("agent.progress", { id, phase: "building" }));
    expect(h.writes()).toBe(0);
    expect((await record(id))?.phase).toBe("building");
    await result(id);
    expect(await record(id)).toMatchObject({ state: "succeeded", phase: "building" });
  });

  test("results for unknown or finished commands are ignored", async () => {
    const id = await enqueue("build");
    await result(id);
    await result(id, "agent.result.failed");
    await result("cmd_nope");
    expect((await record(id))?.state).toBe("succeeded");
    expect(h.finished()).toHaveLength(1);
  });

  test("a cancelled result finishes as cancelled", async () => {
    const id = await enqueue("build");
    await result(id, "agent.result.failed", {
      error: { code: "cancelled", message: "cancelled" },
    });
    expect((await record(id))?.state).toBe("cancelled");
  });

  test("invalid enqueue requests are rejected", async () => {
    await expect(
      h.run(Core.enqueue({ command: { _tag: "stop", groupId: "BAD" }, timeoutSec: 10 })),
    ).rejects.toMatchObject({ _tag: "InvalidCommand" });
    await expect(
      h.run(Core.enqueue({ command: command("stop"), timeoutSec: 0 })),
    ).rejects.toMatchObject({ _tag: "InvalidCommand" });
  });

  test("listCommands returns newest first", async () => {
    const a = await enqueue("build");
    const b = await enqueue("deploy");
    const list = await h.run(Core.listCommands(10));
    expect(list.map((r) => r.id)).toEqual([b, a]);
    expect((await h.run(Core.listCommands(1))).map((r) => r.id)).toEqual([b]);
  });
});

describe("cancel", () => {
  beforeEach(online);

  test("a queued command is cancelled and reported", async () => {
    await enqueue("build");
    const deploy = await enqueue("deploy");
    await h.run(Core.cancel(deploy));
    expect((await record(deploy))?.state).toBe("cancelled");
    expect(h.finished()).toMatchObject([
      { commandId: deploy, ok: false, error: { code: "cancelled" } },
    ]);
  });

  test("a sent command gets a cancel frame and waits for the agent", async () => {
    const id = await enqueue("build");
    await h.run(Core.cancel(id));
    expect(h.frames().at(-1)).toEqual({ v: 1, type: "cancel", id });
    expect((await record(id))?.state).toBe("sent");
  });

  test("without an agent, an in-flight command is cancelled locally", async () => {
    const id = await enqueue("build");
    const next = await enqueue("deploy");
    h.disconnect();
    await h.run(Core.cancel(id));
    expect((await record(id))?.state).toBe("cancelled");
    expect((await record(next))?.state).toBe("queued");
  });
});

describe("deadlines and alarms", () => {
  beforeEach(online);

  test("expired commands fail with timeout, get cancelled, and the next one runs", async () => {
    const build = await enqueue("build", 60);
    const deploy = await enqueue("deploy", 120);
    expect(h.alarm).toBe(T0 + 60_000);

    h.now = T0 + 60_000;
    await fireAlarm();

    expect(await record(build)).toMatchObject({ state: "failed", error: { code: "timeout" } });
    expect(h.frames()).toContainEqual({ v: 1, type: "cancel", id: build });
    expect(h.commandsSent().map((f) => f.id)).toEqual([build, deploy]);
    expect(h.alarm).toBe(T0 + 60_000 + 120_000);
    expect(h.finished()).toMatchObject([{ commandId: build, error: { code: "timeout" } }]);
  });

  test("the alarm is only written when the earliest deadline changes", async () => {
    await enqueue("build", 60);
    const sets = h.alarmSets;
    await enqueue("deploy", 60);
    await say(fixture("agent.heartbeat"));
    expect(h.alarmSets).toBe(sets);
    await enqueue("logs", 10);
    expect(h.alarm).toBe(T0 + 10_000);
    expect(h.alarmSets).toBe(sets + 1);
  });

  test("the alarm is cleared when nothing is pending", async () => {
    const id = await enqueue("build", 60);
    await result(id);
    expect(h.alarm).toBeNull();
  });

  test("queued commands expire after a day; immediate ones after their timeout", async () => {
    h.disconnect();
    const build = await enqueue("build", 60);
    const logs = await enqueue("logs", 30);
    expect(h.alarm).toBe(T0 + 30_000);
    h.now = T0 + 30_000;
    await fireAlarm();
    expect((await record(logs))?.error?.code).toBe("timeout");
    expect(h.alarm).toBe(T0 + QUEUED_MAX_AGE_MS);
    h.now = T0 + QUEUED_MAX_AGE_MS;
    await fireAlarm();
    expect(await record(build)).toMatchObject({ state: "failed", error: { code: "timeout" } });
    expect(h.alarm).toBeNull();
  });
});

describe("heartbeats", () => {
  beforeEach(online);

  test("writes are rare: first beat, group changes, and every 10 minutes", async () => {
    h.resetWrites();
    const beats = 30;
    for (let i = 0; i < beats; i++) {
      h.now = T0 + i * 60_000;
      await say(frame("agent.heartbeat", { ts: h.now }));
    }
    // first beat (3 meta rows), then one refresh at 10 and 20 minutes
    expect(h.writes()).toBe(9);

    h.resetWrites();
    const degraded = JSON.parse(fixture("agent.heartbeat")) as { groups: Array<{ state: string }> };
    degraded.groups[0]!.state = "degraded";
    h.now += 60_000;
    await say(JSON.stringify(degraded));
    expect(h.writes()).toBe(3);
    expect((await h.run(Core.status())).groups[0]?.state).toBe("degraded");
  });

  test("status reports metrics and goes offline after three missed beats", async () => {
    await say(fixture("agent.heartbeat"));
    h.now += 30_000;
    await say(fixture("agent.heartbeat"));
    const status = await h.run(Core.status());
    expect(status.online).toBe(true);
    expect(status.metrics?.memAvailableMb).toBe(1400);
    expect(status.lastSeenAt).toBe(h.now);
    expect(status.groups.map((g) => g.id)).toEqual(["api-production"]);

    h.now += 181_000;
    expect((await h.run(Core.status())).online).toBe(false);
    h.pingAt = h.now - 1000;
    expect((await h.run(Core.status())).online).toBe(true);
    h.disconnect();
    expect((await h.run(Core.status())).online).toBe(false);
  });

  test("last-seen survives the socket via onClose", async () => {
    await say(fixture("agent.heartbeat"));
    h.now += PERSIST_INTERVAL_MS / 2;
    await say(fixture("agent.heartbeat"));
    const closed = h.link;
    h.disconnect();
    await h.run(Core.onClose(closed));
    expect((await h.run(Core.status())).lastSeenAt).toBe(h.now);
  });
});

describe("garbage frames", () => {
  beforeEach(online);

  test("are ignored, and the socket closes after 20 in a row", async () => {
    for (let i = 0; i < 19; i++) await say("not json");
    await say(new ArrayBuffer(4));
    expect(h.closes).toEqual([{ code: 1008, reason: "too many invalid frames" }]);
  });

  test("a valid frame resets the count", async () => {
    for (let i = 0; i < 19; i++) await say(frame("agent.heartbeat", { v: 2 }));
    await say(fixture("agent.heartbeat"));
    for (let i = 0; i < 19; i++) await say("{}");
    expect(h.closes).toEqual([]);
    expect(h.link?.garbage).toBe(19);
  });
});

describe("team reports", () => {
  beforeEach(online);

  test("events are forwarded", async () => {
    await say(fixture("agent.event"));
    expect(h.delivered.at(-1)).toEqual({
      kind: "event",
      event: JSON.parse(fixture("agent.event")),
    });
  });

  test("failed deliveries stay in the outbox and are retried in order", async () => {
    h.teamDown = true;
    const id = await enqueue("build");
    await result(id);
    await say(fixture("agent.event"));
    const before = h.delivered.length;
    expect(h.storage.db.query("SELECT count(*) AS n FROM outbox").get()).toEqual({ n: 2 });

    h.teamDown = false;
    await say(fixture("agent.heartbeat"));
    expect(h.delivered.slice(before).map((d) => d.kind)).toEqual(["finished", "event"]);
    expect(h.storage.db.query("SELECT count(*) AS n FROM outbox").get()).toEqual({ n: 0 });
  });
});

describe("admission", () => {
  test("revoke closes the socket and refuses until re-enrollment", async () => {
    await online();
    await h.run(Core.revoke());
    expect(h.closes).toEqual([{ code: 4001, reason: "revoked" }]);
    const ids = { serverId: "srv_01", teamId: "t_1" };
    expect(await h.run(Core.admit(ids))).toBe("revoked");
    await h.run(Core.markEnrolled());
    expect(await h.run(Core.admit(ids))).toBe("ok");
    await h.run(Core.revoke());
    await h.run(Core.init({ ...ids, name: "vps" }));
    expect(await h.run(Core.admit(ids))).toBe("ok");
  });

  test("a connection for another server is refused", async () => {
    expect(await h.run(Core.admit({ serverId: "srv_02", teamId: "t_1" }))).toBe("mismatch");
    expect(await h.run(Core.admit({ serverId: "srv_01", teamId: "t_2" }))).toBe("mismatch");
  });
});

describe("ports", () => {
  const alloc = (groupId: string, ...reqs: Array<[string, number]>) =>
    h.run(
      Core.allocatePorts(
        groupId,
        reqs.map(([container, containerPort]) => ({ container, containerPort })),
      ),
    );

  test("assignments are stable and never shared between groups", async () => {
    const first = await alloc("api", ["app", 3000], ["app", 9090]);
    expect(first.map((p) => p.hostPort)).toEqual([PORT_RANGE.min, PORT_RANGE.min + 1]);
    const again = await alloc("api", ["app", 9090], ["app", 3000], ["worker", 3000]);
    expect(again).toEqual([
      { container: "app", containerPort: 9090, hostPort: PORT_RANGE.min + 1 },
      { container: "app", containerPort: 3000, hostPort: PORT_RANGE.min },
      { container: "worker", containerPort: 3000, hostPort: PORT_RANGE.min + 2 },
    ]);
    const other = await alloc("web", ["app", 3000]);
    expect(other[0]?.hostPort).toBe(PORT_RANGE.min + 3);

    await h.run(Core.releasePorts("api"));
    const reused = await alloc("db", ["db", 5432]);
    expect(reused[0]?.hostPort).toBe(PORT_RANGE.min);
    expect((await alloc("web", ["app", 3000]))[0]?.hostPort).toBe(PORT_RANGE.min + 3);
  });

  test("fails without partial writes when the range is exhausted", async () => {
    h.storage.transactionSync(() => {
      for (let p = PORT_RANGE.min; p < PORT_RANGE.max; p++) {
        h.storage.sql.exec(
          "INSERT INTO ports (group_id, container, container_port, host_port) VALUES ('x', 'c', ?, ?)",
          p - PORT_RANGE.min + 1,
          p,
        );
      }
    });
    await expect(alloc("api", ["a", 1], ["b", 2])).rejects.toMatchObject({
      _tag: "PortsExhausted",
    });
    expect((await alloc("api", ["a", 1]))[0]?.hostPort).toBe(PORT_RANGE.max);
  });

  test("rejects invalid requests", async () => {
    await expect(alloc("api", ["app", 70000])).rejects.toMatchObject({
      _tag: "InvalidPortRequest",
    });
  });
});
