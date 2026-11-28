import { describe, expect, test } from "bun:test";
import {
  type AppliedResource,
  canonicalJson,
  fingerprint,
  fnv1a64,
  parseImage,
  planEnvironment,
  type ResolvedEnvironment,
  type Resource,
} from "../src/index.ts";
import { app, file, parseOk, pg, redis, service } from "./helpers.ts";

const resources = (raw: Record<string, unknown>): Readonly<Record<string, Resource>> =>
  parseOk(file(raw)).resources;

const applied = (raw: Record<string, unknown>): ReadonlyArray<AppliedResource> =>
  Object.values(resources(raw)).map((spec) => ({
    key: spec.key,
    type: spec.type,
    fingerprint: fingerprint(spec),
    spec,
  }));

const env = (
  raw: Record<string, unknown>,
  moved: ResolvedEnvironment["moved"] = [],
): ResolvedEnvironment => ({
  name: "production",
  branch: "main",
  resources: resources(raw),
  moved,
});

describe("fingerprint", () => {
  test("canonical JSON sorts keys and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }], c: null })).toBe(
      '{"a":[{"d":1}],"b":1,"c":null}',
    );
  });

  test("FNV-1a 64 known vectors", () => {
    expect(fnv1a64("")).toBe("cbf29ce484222325");
    expect(fnv1a64("a")).toBe("af63dc4c8601ec8c");
    expect(fnv1a64("foobar")).toBe("85944171f73967e8");
  });

  test("stable under key order, ignores the resource key, changes with the spec", () => {
    const a = resources({ api: app({ env: { A: { value: "1" }, B: { value: "2" } } }) })["api"]!;
    const b = resources({ api: app({ env: { B: { value: "2" }, A: { value: "1" } } }) })["api"]!;
    const c = resources({ api: app({ env: { A: { value: "1" } } }) })["api"]!;
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(a)).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint({ ...a, key: "other" })).toBe(fingerprint(a));
    expect(fingerprint(a)).not.toBe(fingerprint(c));
  });
});

describe("planEnvironment", () => {
  test("no changes", () => {
    const raw = { api: app(), db: pg() };
    expect(planEnvironment(applied(raw), env(raw))).toEqual({ changes: [], destructive: false });
  });

  test("creates, databases first", () => {
    const plan = planEnvironment(
      [],
      env({ web: app(), db: pg(), cache: redis(), stats: service() }),
    );
    expect(plan.changes.map((c) => [c.action, c.resourceKey])).toEqual([
      ["create", "cache"],
      ["create", "db"],
      ["create", "stats"],
      ["create", "web"],
    ]);
    expect(plan.destructive).toBe(false);
  });

  test("update lists field paths, never values", () => {
    const before = { api: app({ env: { A: { value: "secret-1" } }, limits: { memory: "256m" } }) };
    const after = {
      api: app({
        env: { A: { value: "secret-2" }, B: { required: true } },
        limits: { memory: "512m" },
        ports: { exposes: "80" },
        domains: ["https://a.com"],
      }),
    };
    const plan = planEnvironment(applied(before), env(after));
    expect(plan.changes).toEqual([
      {
        resourceKey: "api",
        action: "update",
        destructive: false,
        fields: ["domains", "env.A", "env.B", "exposes", "limits.memoryMb"],
      },
    ]);
    expect(JSON.stringify(plan)).not.toContain("secret");
  });

  test("a removed variable is destructive", () => {
    const plan = planEnvironment(
      applied({ api: app({ env: { A: { value: "1" }, B: { value: "2" } } }) }),
      env({ api: app({ env: { A: { value: "1" } } }) }),
    );
    expect(plan.changes).toEqual([
      { resourceKey: "api", action: "update", destructive: true, fields: ["env.B"] },
    ]);
    expect(plan.destructive).toBe(true);
  });

  test("a removed storage is destructive, an added one is not", () => {
    const one = { api: app({ storages: { a: { mount: "/a" } } }) };
    const two = { api: app({ storages: { a: { mount: "/a" }, b: { mount: "/b" } } }) };
    const added = planEnvironment(applied(one), env(two));
    expect(added.changes).toEqual([
      { resourceKey: "api", action: "update", destructive: false, fields: ["storages.b"] },
    ]);
    const removed = planEnvironment(applied(two), env(one));
    expect(removed.changes[0]).toMatchObject({ destructive: true, fields: ["storages.b"] });
  });

  test("remove is destructive and comes last, apps before databases", () => {
    const plan = planEnvironment(
      applied({ api: app(), db: pg(), keep: app() }),
      env({ keep: app() }),
    );
    expect(plan.changes).toEqual([
      { resourceKey: "api", action: "remove", destructive: true, fields: [] },
      { resourceKey: "db", action: "remove", destructive: true, fields: [] },
    ]);
    expect(plan.destructive).toBe(true);
  });

  test("type change is a replace", () => {
    const plan = planEnvironment(applied({ cache: redis() }), env({ cache: pg() }));
    expect(plan.changes).toEqual([
      { resourceKey: "cache", action: "replace", destructive: true, fields: ["type"] },
    ]);
  });

  test("database image major change is a replace, minor is an update", () => {
    const at = (image: string) => ({ db: pg({ image }) });
    const major = planEnvironment(
      applied(at("docker.io/library/postgres:16-alpine")),
      env(at("docker.io/library/postgres:17-alpine")),
    );
    expect(major.changes).toEqual([
      { resourceKey: "db", action: "replace", destructive: true, fields: ["image"] },
    ]);
    const minor = planEnvironment(applied(at("postgres:17.1")), env(at("postgres:17.2-alpine")));
    expect(minor.changes).toEqual([
      { resourceKey: "db", action: "update", destructive: false, fields: ["image"] },
    ]);
    // The default image is postgres 17: spelling it out is not a replace.
    const explicit = planEnvironment(applied({ db: pg() }), env(at("postgres:17")));
    expect(explicit.changes[0]?.action).toBe("update");
    const otherImage = planEnvironment(applied({ db: pg() }), env(at("postgis/postgis:17-3.5")));
    expect(otherImage.changes[0]?.action).toBe("replace");
    const redisMajor = planEnvironment(
      applied({ c: redis() }),
      env({ c: redis({ image: "redis:8" }) }),
    );
    expect(redisMajor.changes[0]?.action).toBe("replace");
  });

  test("rename keeps data, then updates what changed", () => {
    const plan = planEnvironment(
      applied({ web: app({ env: { A: { value: "1" } } }) }),
      env({ api: app({ env: { A: { value: "2" } } }) }, [{ from: "web", to: "api" }]),
    );
    expect(plan.changes).toEqual([
      { resourceKey: "api", from: "web", action: "rename", destructive: false, fields: ["key"] },
      { resourceKey: "api", action: "update", destructive: false, fields: ["env.A"] },
    ]);
    expect(plan.destructive).toBe(false);
  });

  test("a plain rename has one change", () => {
    const plan = planEnvironment(
      applied({ web: app() }),
      env({ api: app() }, [{ from: "web", to: "api" }]),
    );
    expect(plan.changes).toEqual([
      { resourceKey: "api", from: "web", action: "rename", destructive: false, fields: ["key"] },
    ]);
  });

  test("an already applied rename is ignored", () => {
    const plan = planEnvironment(
      applied({ api: app() }),
      env({ api: app() }, [{ from: "web", to: "api" }]),
    );
    expect(plan.changes).toEqual([]);
  });

  test("without moved, a new key is a remove and a create", () => {
    const plan = planEnvironment(applied({ web: app() }), env({ api: app() }));
    expect(plan.changes.map((c) => c.action)).toEqual(["create", "remove"]);
  });

  test("service fields", () => {
    const plan = planEnvironment(
      applied({ s: service() }),
      env({
        s: service({
          services: { web: { domains: ["https://s.com"] } },
          "x-memory": { default: "256m", web: "1g" },
        }),
      }),
    );
    expect(plan.changes[0]?.fields).toEqual(["memory.perService.web", "services.web"]);
  });

  test("a stale fingerprint over an identical spec is not a change", () => {
    const raw = { api: app() };
    const stale = applied(raw).map((a) => ({ ...a, fingerprint: "0000000000000000" }));
    expect(planEnvironment(stale, env(raw)).changes).toEqual([]);
  });
});

describe("parseImage", () => {
  test.each([
    ["postgres:17-alpine", "docker.io/library/postgres", 17],
    ["docker.io/library/postgres:16", "docker.io/library/postgres", 16],
    ["ghcr.io/acme/pg:v15.2", "ghcr.io/acme/pg", 15],
    ["localhost:5000/redis:7", "localhost:5000/redis", 7],
    ["redis", "docker.io/library/redis", undefined],
    ["postgres@sha256:abc", "docker.io/library/postgres", undefined],
  ] as const)("%s", (image, repository, major) => {
    const parsed = parseImage(image);
    expect(parsed.repository).toBe(repository);
    expect(parsed.major).toBe(major);
  });
});
