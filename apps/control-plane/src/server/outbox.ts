/**
 * Reports for the TeamDO, kept in the `outbox` table until delivered. Delivery is in push
 * order and at least once: an item leaves the outbox only after its delivery succeeded.
 */
import { Effect, Result } from "effect";
import type { Storage } from "../lib/sql.ts";
import type { Memory, Outgoing } from "./services.ts";

export type Deliver = (item: Outgoing) => Effect.Effect<void, { readonly message: string }>;

export interface Outbox {
  readonly push: (item: Outgoing) => void;
  /**
   * Delivers pending items in order and stops at the first failure; the rest wait for the
   * next drain. `connect` is called only when there may be something to deliver, and gives
   * no target while the server has no identity. A drain already running makes this a no-op.
   */
  readonly drain: (connect: () => Deliver | undefined) => Effect.Effect<void>;
}

export const makeOutbox = (
  storage: Storage,
  memory: Pick<Memory, "outboxPending" | "flushing">,
): Outbox => {
  const first = () =>
    storage.sql
      .exec<{ seq: number; payload: string }>(
        "SELECT seq, payload FROM outbox ORDER BY seq LIMIT 1",
      )
      .toArray()[0];

  return {
    push: (item) => {
      storage.sql.exec(
        "INSERT INTO outbox (kind, payload) VALUES (?, ?)",
        item.kind,
        JSON.stringify(item),
      );
      memory.outboxPending = true;
    },
    drain: (connect) =>
      Effect.gen(function* () {
        if (memory.flushing || memory.outboxPending === false) return;
        const deliver = connect();
        if (!deliver) return;
        memory.flushing = true;
        yield* Effect.gen(function* () {
          while (true) {
            const row = first();
            if (!row) {
              memory.outboxPending = false;
              return;
            }
            const delivered = yield* Effect.result(deliver(JSON.parse(row.payload) as Outgoing));
            if (Result.isFailure(delivered)) {
              yield* Effect.logWarning("team report failed, will retry", delivered.failure.message);
              return;
            }
            storage.sql.exec("DELETE FROM outbox WHERE seq = ?", row.seq);
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              memory.flushing = false;
            }),
          ),
        );
      }),
  };
};
