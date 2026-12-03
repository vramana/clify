/** Fakes for the ServerDO core services, on bun:sqlite. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, References } from "effect";
import { secretBox } from "../src/lib/crypto.ts";
import { migrate, type SqlValue, type Storage } from "../src/lib/sql.ts";
import {
  AgentLink,
  AlarmClock,
  CommandIds,
  type LinkState,
  makeMemory,
  type Outgoing,
  SealError,
  Sealer,
  ServerClock,
  ServerMemory,
  type ServerServices,
  ServerStorage,
  Team,
  TeamUnavailable,
} from "../src/server/services.ts";
import { MIGRATIONS } from "../src/server/schema.ts";
import { memoryStorage } from "./sqlite.ts";

const fixtures = join(import.meta.dir, "..", "..", "..", "packages", "protocol", "fixtures");

export const fixture = (name: string): string =>
  readFileSync(join(fixtures, `${name}.json`), "utf8");

/** A fixture with fields replaced, re-serialized as a frame. */
export const frame = (name: string, patch: Record<string, unknown> = {}): string =>
  JSON.stringify({ ...JSON.parse(fixture(name)), ...patch });

export const T0 = 1_800_000_000_000;

export const makeHarness = async () => {
  const base = memoryStorage();
  let writes = 0;
  const storage: Storage & { db: typeof base.db } = {
    db: base.db,
    transactionSync: base.transactionSync,
    sql: {
      exec: <T extends Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]) => {
        const cursor = base.sql.exec<T>(query, ...bindings);
        writes += cursor.rowsWritten;
        return cursor;
      },
    },
  };
  migrate(storage, MIGRATIONS);

  const box = await secretBox(btoa(String.fromCharCode(...new Uint8Array(32).fill(3))));
  const h = {
    storage,
    now: T0,
    nextId: 0,
    link: null as LinkState | null,
    sent: [] as string[],
    closes: [] as Array<{ code: number; reason: string }>,
    delivered: [] as Outgoing[],
    teamDown: false,
    alarm: null as number | null,
    alarmSets: 0,
    pingAt: null as number | null,
    memory: makeMemory(),
    writes: () => writes,
    resetWrites: () => {
      writes = 0;
    },
    connect: () => {
      h.link = { connectedAt: h.now, ready: false, garbage: 0 };
    },
    disconnect: () => {
      h.link = null;
    },
    frames: () => h.sent.map((f) => JSON.parse(f) as Record<string, any>),
    commandsSent: () => h.frames().filter((f) => f.type === "command"),
    clearSent: () => {
      h.sent.length = 0;
    },
    finished: () => h.delivered.flatMap((d) => (d.kind === "finished" ? [d.report] : [])),
    run: <A, E>(effect: Effect.Effect<A, E, ServerServices>): Promise<A> =>
      Effect.runPromise(
        Effect.provideContext(effect, context).pipe(
          Effect.provideService(References.MinimumLogLevel, "None"),
        ),
      ),
  };

  const context = Context.make(ServerStorage, storage as Storage).pipe(
    Context.add(ServerClock, { now: () => h.now }),
    Context.add(CommandIds, { next: () => `cmd_${String(++h.nextId).padStart(2, "0")}` }),
    Context.add(AgentLink, {
      state: () => h.link,
      setState: (s) => {
        if (h.link) h.link = s;
      },
      send: (f) => {
        if (!h.link) return false;
        h.sent.push(f);
        return true;
      },
      close: (code, reason) => {
        if (!h.link) return;
        h.closes.push({ code, reason });
        h.link = null;
      },
      lastPingAt: () => (h.link ? h.pingAt : null),
    }),
    Context.add(Team, {
      deliver: (_teamId, _serverId, item) =>
        h.teamDown
          ? Effect.fail(new TeamUnavailable({ message: "down" }))
          : Effect.sync(() => {
              h.delivered.push(item);
            }),
    }),
    Context.add(Sealer, {
      seal: (plain, aad) =>
        Effect.tryPromise({
          try: () => box.encrypt(plain, aad),
          catch: (e) => new SealError({ message: String(e) }),
        }),
      open: (sealed, aad) =>
        Effect.tryPromise({
          try: () => box.decrypt(sealed, aad),
          catch: (e) => new SealError({ message: String(e) }),
        }),
    }),
    Context.add(AlarmClock, {
      get: () => Effect.sync(() => h.alarm),
      set: (at) =>
        Effect.sync(() => {
          h.alarm = at;
          h.alarmSets++;
        }),
    }),
    Context.add(ServerMemory, h.memory),
  );
  return h;
};

export type Harness = Awaited<ReturnType<typeof makeHarness>>;
