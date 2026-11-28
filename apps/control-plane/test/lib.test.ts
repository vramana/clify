import { describe, expect, test } from "bun:test";
import { hmacSha256Hex, secretBox, sha256Hex, timingSafeEqual } from "../src/lib/crypto.ts";
import { migrate } from "../src/lib/sql.ts";
import { memoryStorage } from "./sqlite.ts";

describe("crypto", () => {
  test("secretBox round-trips and binds the aad", async () => {
    const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
    const box = await secretBox(key);
    const sealed = await box.encrypt("hunter2", "team:t:var:X");
    expect(await box.decrypt(sealed, "team:t:var:X")).toBe("hunter2");
    await expect(box.decrypt(sealed, "team:t:var:Y")).rejects.toThrow();
  });

  test("hashes are hex", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(await hmacSha256Hex("key", "body")).toHaveLength(64);
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
  });
});

describe("sql", () => {
  test("migrations run once", () => {
    const storage = memoryStorage();
    const migrations = ["CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"];
    migrate(storage, migrations);
    migrate(storage, migrations);
    storage.sql.exec("INSERT INTO t (v) VALUES (?)", "a");
    expect(storage.sql.exec<{ v: string }>("SELECT v FROM t").one().v).toBe("a");
  });
});
