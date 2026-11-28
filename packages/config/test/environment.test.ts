import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import {
  type ApplicationResource,
  type DatabaseResource,
  mergeOverride,
  resolveEnvironment,
} from "../src/index.ts";
import { app, file, fixture, parseOk, pathsOf, pg, run } from "./helpers.ts";

const resolveOk = (text: string, branch: string, defaultBranch = "main") => {
  const result = run(resolveEnvironment(parseOk(text), branch, defaultBranch));
  if (Result.isFailure(result)) throw new Error(JSON.stringify(result.failure.issues));
  return result.success;
};

describe("mergeOverride", () => {
  test("objects merge by key, lists replace, null removes", () => {
    expect(
      mergeOverride(
        { a: 1, b: { c: 2, d: 3 }, list: [1, 2], gone: true },
        { b: { d: 4, e: 5 }, list: [3], gone: null, added: { x: null, y: 1 } },
      ),
    ).toEqual({ a: 1, b: { c: 2, d: 4, e: 5 }, list: [3], added: { y: 1 } });
  });

  test("null at the top removes the value", () => {
    expect(mergeOverride({ a: 1 }, null)).toBeUndefined();
  });
});

describe("resolveEnvironment", () => {
  const full = fixture("full.json");

  test("no environments: production on the default branch", () => {
    const text = file({ api: app() });
    const env = resolveOk(text, "main");
    expect(env?.name).toBe("production");
    expect(env?.branch).toBe("main");
    expect(Object.keys(env?.resources ?? {})).toEqual(["api"]);
    expect(resolveOk(text, "feature")).toBeNull();
  });

  test("a branch that no environment tracks", () => {
    expect(resolveOk(full, "feature")).toBeNull();
    // With environments declared, the default branch is not implied.
    expect(resolveOk(full, "trunk", "trunk")).toBeNull();
  });

  test("environment without overrides gets the shared resources", () => {
    const env = resolveOk(full, "main");
    expect(env?.name).toBe("production");
    expect(Object.keys(env?.resources ?? {}).sort()).toEqual(["api", "cache", "db", "stats"]);
    expect(env?.moved).toEqual([{ from: "web", to: "api" }]);
  });

  test("overrides merge, replace lists and remove with null", () => {
    const env = resolveOk(full, "staging");
    expect(env?.name).toBe("staging");
    expect(Object.keys(env?.resources ?? {}).sort()).toEqual(["api", "cache", "db"]);
    const api = env?.resources["api"] as ApplicationResource;
    expect(api.domains).toEqual(["https://staging-api.acme.com"]);
    expect(api.limits).toEqual({ memoryMb: 256, cpus: 1.5 });
    expect(api.storages).toEqual([]);
    expect(api.env["STRIPE_KEY"]).toMatchObject({ kind: "value", value: "sk_test_123" });
    expect(api.env["NPM_TOKEN"]).toBeUndefined();
    expect(api.env["NODE_ENV"]).toMatchObject({ kind: "value", value: "production" });
    expect(api.healthCheck?.path).toBe("/healthz");
    expect((env?.resources["db"] as DatabaseResource).backups).toEqual([]);
  });

  test("an override can add a resource", () => {
    const text = file(
      { api: app() },
      { environments: { dev: { branch: "dev", resources: { scratch: pg() } } } },
    );
    expect(Object.keys(resolveOk(text, "dev")?.resources ?? {}).sort()).toEqual(["api", "scratch"]);
  });

  test("an override can change the server", () => {
    const text = file(
      { api: app() },
      { environments: { dev: { branch: "dev", resources: { api: { server: "small" } } } } },
    );
    expect(resolveOk(text, "dev")?.resources["api"]).toMatchObject({ server: "small" });
  });

  test("the merged result is validated", () => {
    const valid = file(
      { api: app(), db: pg() },
      { environments: { dev: { branch: "dev", resources: { db: null } } } },
    );
    expect(resolveOk(valid, "dev")?.resources["db"]).toBeUndefined();

    const withRef = file(
      { api: app({ env: { DATABASE_URL: { ref: "resource.db.internal_url" } } }), db: pg() },
      { environments: { dev: { branch: "dev", resources: { db: null } } } },
    );
    expect(pathsOf(withRef)).toEqual(["environments.dev.resources.api.env.DATABASE_URL.ref"]);

    // resolveEnvironment validates on its own too, e.g. for a stored file.
    const stored = {
      ...parseOk(
        file({
          api: app({ env: { DATABASE_URL: { ref: "resource.db.internal_url" } } }),
          db: pg(),
        }),
      ),
      environments: { dev: { branch: "dev", overrides: { db: null } } },
    };
    const failure = run(resolveEnvironment(stored, "dev", "main"));
    if (Result.isSuccess(failure)) throw new Error("expected a failure");
    expect(failure.failure.issues.map((i) => i.path)).toEqual([
      "environments.dev.resources.api.env.DATABASE_URL.ref",
    ]);
  });

  test("a stored and reloaded ConfigFile still resolves", () => {
    const reloaded = JSON.parse(JSON.stringify(parseOk(full)));
    const result = run(resolveEnvironment(reloaded, "staging", "main"));
    if (Result.isFailure(result)) throw new Error("expected success");
    expect(Object.keys(result.success?.resources ?? {}).sort()).toEqual(["api", "cache", "db"]);
  });

  test("without raw resources, overrides can't be merged", () => {
    const { rawResources: _r, ...noRaw } = parseOk(full);
    const result = run(resolveEnvironment(noRaw, "staging", "main"));
    expect(Result.isFailure(result)).toBe(true);
  });
});
