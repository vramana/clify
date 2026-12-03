import { beforeEach, describe, expect, test } from "bun:test";
import { Effect, References } from "effect";
import { migrate } from "../src/lib/sql.ts";
import { makeMeta, type Meta } from "../src/server/meta.ts";
import { type Deliver, makeOutbox, type Outbox } from "../src/server/outbox.ts";
import { MIGRATIONS } from "../src/server/schema.ts";
import { makeMemory, type Memory, type Outgoing } from "../src/server/services.ts";
import { memoryStorage } from "./sqlite.ts";

const event = (n: number): Outgoing => ({
  kind: "event",
  event: { v: 1, type: "event", ts: n, kind: "agent.started", detail: {} } as never,
});

let storage: ReturnType<typeof memoryStorage>;
let memory: Memory;
let outbox: Outbox;

beforeEach(() => {
  storage = memoryStorage();
  migrate(storage, MIGRATIONS);
  memory = makeMemory();
  outbox = makeOutbox(storage, memory);
});

const drain = (connect: () => Deliver | undefined) =>
  Effect.runPromise(
    outbox.drain(connect).pipe(Effect.provideService(References.MinimumLogLevel, "None")),
  );

const recorder = () => {
  const got: Outgoing[] = [];
  let down = false;
  const deliver: Deliver = (item) =>
    down ? Effect.fail({ message: "down" }) : Effect.sync(() => void got.push(item));
  return { got, deliver, setDown: (d: boolean) => (down = d) };
};

describe("outbox", () => {
  test("delivers in push order and empties", async () => {
    const r = recorder();
    outbox.push(event(1));
    outbox.push(event(2));
    outbox.push(event(3));
    await drain(() => r.deliver);
    expect(r.got).toEqual([event(1), event(2), event(3)]);
    await drain(() => r.deliver);
    expect(r.got).toHaveLength(3);
  });

  test("stops at the first failure and retries from there", async () => {
    const r = recorder();
    outbox.push(event(1));
    outbox.push(event(2));
    r.setDown(true);
    await drain(() => r.deliver);
    expect(r.got).toEqual([]);
    r.setDown(false);
    outbox.push(event(3));
    await drain(() => r.deliver);
    expect(r.got).toEqual([event(1), event(2), event(3)]);
  });

  test("without a target nothing leaves, and connect is skipped when known empty", async () => {
    const r = recorder();
    outbox.push(event(1));
    await drain(() => undefined);
    let asked = 0;
    await drain(() => {
      asked++;
      return r.deliver;
    });
    expect(r.got).toEqual([event(1)]);
    await drain(() => {
      asked++;
      return r.deliver;
    });
    expect(asked).toBe(1);
  });

  test("items survive a restart of the instance", async () => {
    outbox.push(event(1));
    const r = recorder();
    await Effect.runPromise(makeOutbox(storage, makeMemory()).drain(() => r.deliver));
    expect(r.got).toEqual([event(1)]);
  });

  test("a drain already running makes another one a no-op", async () => {
    const r = recorder();
    outbox.push(event(1));
    let inner = 0;
    await drain(
      () => (item) =>
        Effect.gen(function* () {
          yield* outbox.drain(() => {
            inner++;
            return r.deliver;
          });
          yield* r.deliver(item);
        }),
    );
    expect(inner).toBe(0);
    expect(r.got).toEqual([event(1)]);
  });
});

describe("meta", () => {
  let meta: Meta;
  beforeEach(() => {
    meta = makeMeta(storage);
  });

  test("starts empty", () => {
    expect(meta.read()).toMatchObject({ serverId: undefined, revoked: false, groups: undefined });
  });

  test("round-trips typed fields and leaves absent ones alone", () => {
    meta.update({ serverId: "srv_1", lastSeenAt: 42, groups: [] });
    meta.update({ name: "vps", lastSeenAt: undefined });
    expect(meta.read()).toMatchObject({
      serverId: "srv_1",
      name: "vps",
      lastSeenAt: 42,
      groups: [],
    });
  });

  test("revoked is set and cleared", () => {
    meta.update({ revoked: true });
    expect(meta.read().revoked).toBe(true);
    meta.update({ revoked: false });
    expect(meta.read().revoked).toBe(false);
  });
});
