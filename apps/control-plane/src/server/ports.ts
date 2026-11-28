/**
 * Host port allocation. Assignments are stable per (group, container, container port) and a
 * host port belongs to at most one assignment, enforced by a UNIQUE index.
 */
import { Effect, Schema } from "effect";
import type { PortAssignment, PortRequest } from "../contracts.ts";
import type { Storage } from "../lib/sql.ts";

/** The default `hostPortRange` of policy.toml. */
export const PORT_RANGE = { min: 20000, max: 29999 } as const;

export class PortsExhausted extends Schema.TaggedError<PortsExhausted>()("PortsExhausted", {
  message: Schema.String,
}) {}

export class InvalidPortRequest extends Schema.TaggedError<InvalidPortRequest>()(
  "InvalidPortRequest",
  { message: Schema.String },
) {}

const PortRequests = Schema.Array(
  Schema.Struct({
    container: Schema.String.check(Schema.isMinLength(1)),
    containerPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  }),
);

type Row = { container: string; container_port: number; host_port: number };

export const allocatePorts = Effect.fnUntraced(function* (
  storage: Storage,
  groupId: string,
  input: ReadonlyArray<PortRequest>,
) {
  const requests = yield* Schema.decodeUnknownEffect(PortRequests)(input).pipe(
    Effect.mapError((e) => new InvalidPortRequest({ message: e.message })),
  );
  const result = storage.transactionSync(() => {
    const existing = storage.sql
      .exec<Row>(
        "SELECT container, container_port, host_port FROM ports WHERE group_id = ?",
        groupId,
      )
      .toArray();
    const used = new Set(
      storage.sql
        .exec<{ host_port: number }>("SELECT host_port FROM ports")
        .toArray()
        .map((r) => r.host_port),
    );
    let cursor: number = PORT_RANGE.min;
    const out: PortAssignment[] = [];
    const fresh: Row[] = [];
    for (const req of requests) {
      const found = [...existing, ...fresh].find(
        (r) => r.container === req.container && r.container_port === req.containerPort,
      );
      if (found) {
        out.push({ ...req, hostPort: found.host_port });
        continue;
      }
      while (cursor <= PORT_RANGE.max && used.has(cursor)) cursor++;
      if (cursor > PORT_RANGE.max) return null;
      used.add(cursor);
      fresh.push({
        container: req.container,
        container_port: req.containerPort,
        host_port: cursor,
      });
      out.push({ ...req, hostPort: cursor });
    }
    for (const r of fresh) {
      storage.sql.exec(
        "INSERT INTO ports (group_id, container, container_port, host_port) VALUES (?, ?, ?, ?)",
        groupId,
        r.container,
        r.container_port,
        r.host_port,
      );
    }
    return out;
  });
  if (result === null) {
    return yield* new PortsExhausted({
      message: `no free host port in ${PORT_RANGE.min}-${PORT_RANGE.max}`,
    });
  }
  return result;
});

export const releasePorts = (storage: Storage, groupId: string): void => {
  storage.sql.exec("DELETE FROM ports WHERE group_id = ?", groupId);
};
