import { describe, expect, test } from "bun:test";
import {
  type ApplicationResource,
  type EnvVarSpec,
  generatedKey,
  resolveVariables,
  type VariableContext,
} from "../src/index.ts";
import { app, file, fixture, parseOk } from "./helpers.ts";

const shared: Readonly<Record<string, string>> = {
  "team.SENDGRID_KEY": "sg",
  "environment.FLAGS": "a,b",
};

const context = (
  stored: Record<string, string> = {},
  overrides: Partial<VariableContext> = {},
): VariableContext & { calls: Array<string> } => {
  const calls: Array<string> = [];
  return {
    calls,
    shared: (scope, key) => shared[`${scope}.${key}`],
    stored: (key) => stored[key],
    resourceRef: (key, field) =>
      key === "db" && field === "internal_url" ? "postgres://shop:pw@db:5432/shop" : undefined,
    generate: (kind, length) => {
      calls.push(`${kind}:${length}`);
      return `gen-${kind}-${length}`;
    },
    ...overrides,
  };
};

const envOf = (raw: Record<string, unknown>): Readonly<Record<string, EnvVarSpec>> =>
  (parseOk(file({ api: app({ env: raw }) })).resources["api"] as ApplicationResource).env;

describe("resolveVariables", () => {
  test("the full fixture", () => {
    const api = parseOk(fixture("full.json")).resources["api"] as ApplicationResource;
    const ctx = context({ STRIPE_KEY: "sk_live", NPM_TOKEN: "npm" });
    const resolved = resolveVariables(api.env, ctx);
    expect(resolved).toEqual({
      env: { NODE_ENV: "production" },
      secretEnv: {
        DATABASE_URL: "postgres://shop:pw@db:5432/shop",
        FEATURE_FLAGS: "a,b",
        SENDGRID_KEY: "sg",
        SESSION_SECRET: "gen-password-64",
        STRIPE_KEY: "sk_live",
      },
      buildArgs: { NODE_ENV: "production", NPM_TOKEN: "npm" },
      generated: { "SESSION_SECRET#1": "gen-password-64" },
      missing: ["REDIS_URL"],
    });
  });

  test("generated values are reused per rotation", () => {
    const env = envOf({ S: { generate: "base64", length: 16, rotation: 2 } });
    const ctx = context({ [generatedKey("S", 2)]: "kept" });
    const resolved = resolveVariables(env, ctx);
    expect(resolved.secretEnv).toEqual({ S: "kept" });
    expect(resolved.generated).toEqual({});
    expect(ctx.calls).toEqual([]);

    const rotated = resolveVariables(
      envOf({ S: { generate: "base64", length: 16, rotation: 3 } }),
      ctx,
    );
    expect(rotated.generated).toEqual({ "S#3": "gen-base64-16" });
    expect(ctx.calls).toEqual(["base64:16"]);
  });

  test("generate defaults: length 32, rotation 0", () => {
    const resolved = resolveVariables(envOf({ U: { generate: "uuid" } }), context());
    expect(resolved.generated).toEqual({ "U#0": "gen-uuid-32" });
  });

  test("missing required values and unresolvable refs hold the deploy", () => {
    const resolved = resolveVariables(
      envOf({
        R: { required: true },
        T: { ref: "team.NOPE" },
        E: { ref: "environment.NOPE" },
      }),
      context(),
    );
    expect(resolved.missing).toEqual(["E", "R", "T"]);
    expect(resolved.secretEnv).toEqual({});
  });

  test("runtime: false keeps a variable out of the container", () => {
    const resolved = resolveVariables(
      envOf({
        V: { value: "1", buildtime: true, runtime: false },
        W: { value: "2", runtime: false },
      }),
      context(),
    );
    expect(resolved.env).toEqual({});
    expect(resolved.buildArgs).toEqual({ V: "1" });
  });

  test("an empty value is a value", () => {
    expect(resolveVariables(envOf({ V: { value: "" } }), context()).env).toEqual({ V: "" });
  });
});
