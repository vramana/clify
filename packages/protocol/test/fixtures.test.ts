import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Result } from "effect";
import {
  decodeAgentFrame,
  decodeServerFrame,
  encodeAgentFrame,
  encodeServerFrame,
} from "../src/index.ts";

const dir = join(import.meta.dir, "..", "fixtures");
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));

describe("protocol fixtures", () => {
  test("there are fixtures for both directions", () => {
    expect(files.some((f) => f.startsWith("agent."))).toBe(true);
    expect(files.some((f) => f.startsWith("server."))).toBe(true);
  });

  for (const file of files) {
    test(`${file} decodes and round-trips`, () => {
      const raw = readFileSync(join(dir, file), "utf8");
      const original: unknown = JSON.parse(raw);
      if (file.startsWith("agent.")) {
        const decoded = decodeAgentFrame(raw);
        if (Result.isFailure(decoded)) throw new Error(String(decoded.failure));
        expect(JSON.parse(encodeAgentFrame(decoded.success))).toEqual(original);
      } else {
        const decoded = decodeServerFrame(raw);
        if (Result.isFailure(decoded)) throw new Error(String(decoded.failure));
        expect(JSON.parse(encodeServerFrame(decoded.success))).toEqual(original);
      }
    });
  }

  test("rejects a container name with uppercase letters", () => {
    const raw = readFileSync(join(dir, "server.command.stop.json"), "utf8").replace(
      "api-production",
      "API",
    );
    expect(Result.isFailure(decodeServerFrame(raw))).toBe(true);
  });
});
