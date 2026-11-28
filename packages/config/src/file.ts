import { Effect, Schema } from "effect";
import { ConfigError, ConfigIssue } from "./errors.ts";
import {
  at,
  checkKeys,
  decode,
  isObject,
  Issues,
  readArray,
  readNonEmptyString,
  readObject,
  readString,
} from "./reader.ts";
import {
  domainHost,
  parseResource,
  RESOURCE_KEY,
  refResourceKey,
  resourceKeyMessage,
} from "./resources.ts";
import type { ConfigFile, EnvironmentSpec, ResolvedEnvironment, Resource } from "./types.ts";

const ENVIRONMENT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

type Moved = ReadonlyArray<{ readonly from: string; readonly to: string }>;

/** Objects merge by key, lists and scalars replace, `null` removes. */
export const mergeOverride = (base: unknown, override: unknown): unknown => {
  if (override === undefined) return base;
  if (override === null) return undefined;
  if (!isObject(override)) return override;
  const result: Record<string, unknown> = isObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(override)) {
    const merged = mergeOverride(result[key], value);
    if (merged === undefined) delete result[key];
    else result[key] = merged;
  }
  return result;
};

const envVarRefs = (resource: Resource) =>
  Object.entries(resource.env).flatMap(([name, spec]) =>
    spec.kind === "ref" ? [{ name, ref: spec.ref }] : [],
  );

const resourceDomains = (resource: Resource): ReadonlyArray<{ path: string; domain: string }> => {
  if (resource.type === "application") {
    return resource.domains.map((domain, i) => ({ path: at("domains", i), domain }));
  }
  if (resource.type === "service") {
    return Object.entries(resource.services).flatMap(([service, o]) =>
      o.domains.map((domain, i) => ({
        path: at(at(at("services", service), "domains"), i),
        domain,
      })),
    );
  }
  return [];
};

/** Validates a raw `resources` object and the references between its resources. */
const validateResources = (
  issues: Issues,
  raw: Readonly<Record<string, unknown>>,
  moved: Moved,
): Record<string, Resource> => {
  const resources: Record<string, Resource> = {};
  for (const key of Object.keys(raw).sort()) {
    if (raw[key] === null) continue;
    const resource = parseResource(issues, at("resources", key), key, raw[key]);
    if (resource !== undefined) resources[key] = resource;
  }

  const hosts = new Map<string, string>();
  for (const [key, resource] of Object.entries(resources)) {
    const base = at("resources", key);
    for (const { name, ref } of envVarRefs(resource)) {
      const target = refResourceKey(ref);
      if (target === undefined) continue;
      const path = at(at(at(base, "env"), name), "ref");
      if (target === key) issues.add(path, "a resource can't reference itself");
      else if (raw[target] === undefined || raw[target] === null) {
        issues.add(path, `resource "${target}" is not defined`);
      }
    }
    for (const { path, domain } of resourceDomains(resource)) {
      const host = domainHost(domain);
      const owner = hosts.get(host);
      if (owner !== undefined && owner !== key) {
        issues.add(`${base}.${path}`, `${host} is also a domain of "${owner}"`);
      } else hosts.set(host, key);
    }
  }

  moved.forEach(({ from }, i) => {
    if (raw[from] !== undefined && raw[from] !== null) {
      issues.add(
        at(at("moved", i), "from"),
        `"${from}" is still a resource; a moved key can't be reused`,
      );
    }
  });
  return resources;
};

const parseMoved = (issues: Issues, value: unknown): Moved => {
  const out: Array<{ from: string; to: string }> = [];
  readArray(issues, "moved", value)?.forEach((item, i) => {
    const path = at("moved", i);
    const entry = readObject(issues, path, item);
    if (entry === undefined) {
      if (item === null) issues.add(path, "Expected an object");
      return;
    }
    checkKeys(issues, path, entry, { accept: ["from", "to"], required: ["from", "to"] });
    const from = readString(issues, at(path, "from"), entry["from"]);
    const to = readString(issues, at(path, "to"), entry["to"]);
    if (from === undefined || to === undefined) return;
    let ok = true;
    for (const [k, v] of [
      ["from", from],
      ["to", to],
    ] as const) {
      if (!RESOURCE_KEY.test(v)) {
        issues.add(at(path, k), resourceKeyMessage);
        ok = false;
      }
    }
    if (from === to) {
      issues.add(path, "from and to are the same");
      ok = false;
    }
    if (out.some((m) => m.from === from)) {
      issues.add(at(path, "from"), `"${from}" is moved twice`);
      ok = false;
    }
    if (out.some((m) => m.to === to)) {
      issues.add(at(path, "to"), `two keys move to "${to}"`);
      ok = false;
    }
    if (ok) out.push({ from, to });
  });
  return out;
};

const parseEnvironments = (issues: Issues, value: unknown): Record<string, EnvironmentSpec> => {
  const out: Record<string, EnvironmentSpec> = {};
  const obj = readObject(issues, "environments", value);
  if (obj === undefined) return out;
  if (Object.keys(obj).length === 0) {
    issues.add("environments", "environments needs at least one environment, or leave it out");
  }
  const branches = new Map<string, string>();
  for (const name of Object.keys(obj).sort()) {
    const path = at("environments", name);
    if (!ENVIRONMENT_NAME.test(name)) {
      issues.add(
        path,
        "environment names must use lowercase a-z, 0-9 and -, at most 63 characters",
      );
      continue;
    }
    const env = readObject(issues, path, obj[name]);
    if (env === undefined) {
      if (obj[name] === null) issues.add(path, "Expected an object");
      continue;
    }
    checkKeys(issues, path, env, {
      accept: ["branch", "resources"],
      required: ["branch"],
      reasons: { import: "adopting existing resources is not supported" },
    });
    const branch = readNonEmptyString(issues, at(path, "branch"), env["branch"]);
    const overrides = readObject(issues, at(path, "resources"), env["resources"]) ?? {};
    for (const key of Object.keys(overrides)) {
      if (!RESOURCE_KEY.test(key)) issues.add(at(at(path, "resources"), key), resourceKeyMessage);
    }
    if (branch === undefined) continue;
    const other = branches.get(branch);
    if (other !== undefined) {
      issues.add(at(path, "branch"), `environment "${other}" already tracks branch "${branch}"`);
      continue;
    }
    branches.set(branch, name);
    out[name] = { branch, overrides };
  }
  return out;
};

const prefixed = (prefix: string, issues: ReadonlyArray<ConfigIssue>) =>
  issues.map((i) => new ConfigIssue({ path: `${prefix}.${i.path}`, message: i.message }));

const mergedResources = (
  raw: Readonly<Record<string, unknown>>,
  env: EnvironmentSpec,
): Readonly<Record<string, unknown>> => {
  const result: Record<string, unknown> = { ...raw };
  for (const [key, override] of Object.entries(env.overrides)) {
    const merged = mergeOverride(raw[key], override);
    if (merged === undefined) {
      delete result[key];
      continue;
    }
    // A variable override replaces the whole variable: merging `{ "value" }` into
    // `{ "required": true }` would give a variable with two forms.
    const envOverride = isObject(override) ? override["env"] : undefined;
    if (isObject(merged) && isObject(merged["env"]) && isObject(envOverride)) {
      const vars: Record<string, unknown> = { ...merged["env"] };
      for (const [name, value] of Object.entries(envOverride)) {
        if (value === null) delete vars[name];
        else vars[name] = value;
      }
      result[key] = { ...merged, env: vars };
    } else result[key] = merged;
  }
  return result;
};

const TOP_REASONS = {
  unmanage: "unmanaging resources is not supported; remove the resource from the file instead",
  import: "adopting existing resources is not supported",
  minimum_coolify_version: "clify is not versioned like Coolify; remove it",
};

const parseText = (text: string): { file?: ConfigFile; issues: ReadonlyArray<ConfigIssue> } => {
  const issues = new Issues();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    issues.add("", `invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
    return { issues: issues.list };
  }
  if (!isObject(json)) {
    issues.add("", "the file must be a JSON object");
    return { issues: issues.list };
  }
  checkKeys(issues, "", json, {
    accept: ["$schema", "version", "project", "resources", "environments", "moved"],
    required: ["version", "resources"],
    reasons: TOP_REASONS,
  });
  // Upstream keys whose null value would otherwise pass as "unset".
  for (const key of Object.keys(TOP_REASONS)) {
    if (json[key] === null) issues.add(key, `"${key}" is not supported`);
  }
  if (json["version"] !== undefined && json["version"] !== null) {
    decode(issues, "version", Schema.Literal(1), json["version"]);
  }
  readString(issues, "$schema", json["$schema"]);
  const project = readString(issues, "project", json["project"]);
  const rawResources = readObject(issues, "resources", json["resources"]) ?? {};
  const moved = parseMoved(issues, json["moved"]);
  const environments = parseEnvironments(issues, json["environments"]);

  const resources = validateResources(issues, rawResources, moved);

  // Report issues that only an environment's overrides cause, under that environment.
  const seen = new Set(issues.list.map((i) => `${i.path}\n${i.message}`));
  for (const [name, env] of Object.entries(environments)) {
    if (Object.keys(env.overrides).length === 0) continue;
    const envIssues = new Issues();
    validateResources(envIssues, mergedResources(rawResources, env), moved);
    const fresh = envIssues.list.filter((i) => !seen.has(`${i.path}\n${i.message}`));
    issues.list.push(...prefixed(at("environments", name), fresh));
  }

  if (!issues.ok) return { issues: issues.list };
  return {
    file: {
      version: 1,
      ...(project !== undefined ? { project } : {}),
      resources,
      environments,
      moved,
      rawResources,
    },
    issues: [],
  };
};

/** Parses and validates the raw file text. Every unsupported key is reported, not ignored. */
export const parseConfig = (text: string): Effect.Effect<ConfigFile, ConfigError> =>
  Effect.suspend(() => {
    const { file, issues } = parseText(text);
    return file === undefined ? Effect.fail(new ConfigError({ issues })) : Effect.succeed(file);
  });

/**
 * The environment a push to `branch` updates, with per-environment overrides merged
 * (objects merge by key, lists replace, null removes). `defaultBranch` is the branch
 * of the single implicit environment when the file declares none.
 */
export const resolveEnvironment = (
  file: ConfigFile,
  branch: string,
  defaultBranch: string,
): Effect.Effect<ResolvedEnvironment | null, ConfigError> =>
  Effect.suspend(() => {
    const entries = Object.entries(file.environments);
    if (entries.length === 0) {
      return Effect.succeed(
        branch === defaultBranch
          ? { name: "production", branch, resources: file.resources, moved: file.moved }
          : null,
      );
    }
    const found = entries.find(([, env]) => env.branch === branch);
    if (found === undefined) return Effect.succeed(null);
    const [name, env] = found;
    const resolved = (resources: Readonly<Record<string, Resource>>): ResolvedEnvironment => ({
      name,
      branch,
      resources,
      moved: file.moved,
    });
    if (Object.keys(env.overrides).length === 0) return Effect.succeed(resolved(file.resources));
    if (file.rawResources === undefined) {
      return Effect.fail(
        new ConfigError({
          issues: [
            new ConfigIssue({
              path: at("environments", name),
              message:
                "the file has no raw resources to merge overrides into; parse it with parseConfig",
            }),
          ],
        }),
      );
    }
    const issues = new Issues();
    const resources = validateResources(
      issues,
      mergedResources(file.rawResources, env),
      file.moved,
    );
    if (!issues.ok) {
      return Effect.fail(
        new ConfigError({ issues: prefixed(at("environments", name), issues.list) }),
      );
    }
    return Effect.succeed(resolved(resources));
  });
