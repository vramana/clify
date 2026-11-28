import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { type ConfigFile, ConfigError, parseConfig } from "../src/index.ts";

export const fixture = (name: string): string =>
  readFileSync(join(import.meta.dir, "fixtures", name), "utf8");

export const run = <A, E>(effect: Effect.Effect<A, E>): Result.Result<A, E> =>
  Effect.runSync(Effect.result(effect));

export const parseOk = (text: string): ConfigFile => {
  const result = run(parseConfig(text));
  if (Result.isFailure(result)) {
    throw new Error(result.failure.issues.map((i) => `${i.path}: ${i.message}`).join("\n"));
  }
  return result.success;
};

export const issuesOf = (text: string): ReadonlyArray<{ path: string; message: string }> => {
  const result = run(parseConfig(text));
  if (Result.isSuccess(result)) throw new Error("expected the file to be rejected");
  expect(result.failure).toBeInstanceOf(ConfigError);
  return result.failure.issues.map((i) => ({ path: i.path, message: i.message }));
};

export const pathsOf = (text: string): Array<string> => issuesOf(text).map((i) => i.path);

/** A minimal valid application. */
export const app = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "application",
  build: { pack: "dockerfile" },
  limits: { memory: "256m" },
  ...extra,
});

export const pg = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "postgresql",
  limits: { memory: "512m" },
  ...extra,
});

export const redis = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "redis",
  limits: { memory: "128m" },
  ...extra,
});

export const service = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "service",
  template: "plausible",
  "x-memory": { default: "256m" },
  ...extra,
});

export const file = (
  resources: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): string => JSON.stringify({ version: 1, resources, ...extra });
