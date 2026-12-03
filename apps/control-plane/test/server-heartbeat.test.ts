import { describe, expect, test } from "bun:test";
import type { GroupState } from "@clify/protocol";
import { groupsSignature, PERSIST_INTERVAL_MS, shouldPersist } from "../src/server/heartbeat.ts";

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
