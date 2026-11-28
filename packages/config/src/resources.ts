import { Schema } from "effect";
import {
  at,
  checkKeys,
  decode,
  Issues,
  type Obj,
  opt,
  readArray,
  readBoolean,
  readNonEmptyString,
  readObject,
  readString,
} from "./reader.ts";
import type {
  ApplicationResource,
  BackupSpec,
  DatabaseResource,
  EnvVarSpec,
  FileSpec,
  HealthCheckSpec,
  Limits,
  Resource,
  ServiceResource,
  StorageSpec,
} from "./types.ts";
import { MIN_MEMORY_MB, parseCpus, parseMemoryMb } from "./units.ts";

/** Upstream pattern for resource keys and `moved` entries. */
export const RESOURCE_KEY = /^[a-z][a-z0-9-]{0,62}$/;
export const resourceKeyMessage =
  "resource keys must start with a-z, use only a-z, 0-9 and -, and have at most 63 characters";

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMPOSE_SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const STORAGE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TEMPLATE_SLUG = /^[a-z0-9][a-z0-9._-]*$/;
const DB_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const HEALTH_PATH = /^\/[A-Za-z0-9._~%/?=&+-]*$/;
const CRON_FIELD = /^[0-9*,/-]+$/;

export const SUPPORTED_TYPES = ["application", "service", "postgresql", "redis"] as const;
const UPSTREAM_DATABASES = ["mysql", "mariadb", "mongodb", "keydb", "dragonfly", "clickhouse"];

export const DEFAULT_IMAGES = {
  postgresql: "docker.io/library/postgres:17-alpine",
  redis: "docker.io/library/redis:7-alpine",
} as const;

export const DATA_PATHS = { postgresql: "/var/lib/postgresql/data", redis: "/data" } as const;

const RESERVED_ENV = {
  postgresql: ["POSTGRES_USER", "POSTGRES_DB", "POSTGRES_PASSWORD"],
  redis: ["REDIS_PASSWORD"],
} as const;

// Coolify's defaults for application health checks.
const APP_HEALTH_DEFAULTS = { interval: 5, timeout: 5, retries: 10, startPeriod: 5 };
const DB_HEALTH_DEFAULTS = { interval: 5, timeout: 5, retries: 10, startPeriod: 10 };

const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const COMMON_REASONS = {
  secret_manager: "secret managers are not supported; use team or environment variables",
  settings: "resource settings are not supported",
  destination: "destinations are not supported; use server",
  tags: "tags are not supported",
  storage_backups: "volume backups are not supported; use database backups",
  scheduled_tasks: "scheduled tasks are not supported",
  maintenance: "maintenance mode is not supported",
};

/** Rejects a value unless it equals one of upstream's defaults (exports write them out). */
const onlyDefault = (
  issues: Issues,
  path: string,
  obj: Obj,
  key: string,
  defaults: ReadonlyArray<unknown>,
  reason: string,
): void => {
  const value = obj[key];
  if (value === undefined || value === null || defaults.includes(value)) return;
  issues.add(at(path, key), `"${key}" is not supported: ${reason}`);
};

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

export const refError = (ref: string): string | undefined => {
  if (/^(team|environment)\.[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) return undefined;
  if (/^resource\.[a-z][a-z0-9-]{0,62}\.(internal_url|host|port)$/.test(ref)) return undefined;
  const scope = /^(vault|server|project)\./.exec(ref)?.[1];
  if (scope !== undefined) {
    return `${scope}.X refs are not supported; use team.X, environment.X or resource.<key>.internal_url|host|port`;
  }
  return `invalid ref "${ref}"; use team.X, environment.X or resource.<key>.internal_url|host|port`;
};

/** `resource.<key>.<field>` -> key, for cross-resource checks. */
export const refResourceKey = (ref: string): string | undefined =>
  /^resource\.([a-z][a-z0-9-]{0,62})\./.exec(ref)?.[1];

const FORMS = ["value", "required", "generate", "ref"] as const;

const parseVariable = (
  issues: Issues,
  path: string,
  value: unknown,
  allowContainers: boolean,
): EnvVarSpec | undefined => {
  const obj = readObject(issues, path, value);
  if (obj === undefined) return undefined;
  checkKeys(issues, path, obj, {
    accept: [...FORMS, "length", "rotation", "buildtime", "runtime", "literal", "multiline"].concat(
      allowContainers ? ["containers"] : [],
    ),
    reasons: {
      preview: "preview deployments are not supported",
      containers: "containers is only for services",
    },
  });
  const forms = FORMS.filter((f) => obj[f] !== undefined && obj[f] !== null);
  if (forms.length !== 1) {
    issues.add(
      path,
      forms.length === 0
        ? "a variable needs exactly one of value, required, generate or ref"
        : `a variable needs exactly one of value, required, generate or ref, found ${forms.join(", ")}`,
    );
    return undefined;
  }
  const form = forms[0]!;
  if (form !== "generate") {
    for (const key of ["length", "rotation"]) {
      if (obj[key] !== undefined && obj[key] !== null) {
        issues.add(at(path, key), `"${key}" is only valid with generate`);
      }
    }
  }
  const buildtime = readBoolean(issues, at(path, "buildtime"), obj["buildtime"]) ?? false;
  const runtime = readBoolean(issues, at(path, "runtime"), obj["runtime"]) ?? true;
  readBoolean(issues, at(path, "literal"), obj["literal"]);
  readBoolean(issues, at(path, "multiline"), obj["multiline"]);
  const containers: Array<string> = [];
  const list = allowContainers
    ? readArray(issues, at(path, "containers"), obj["containers"])
    : undefined;
  list?.forEach((item, i) => {
    const name = readString(issues, at(at(path, "containers"), i), item);
    if (name === undefined) return;
    if (!COMPOSE_SERVICE.test(name)) {
      issues.add(at(at(path, "containers"), i), `invalid Compose service name "${name}"`);
    } else if (containers.includes(name)) {
      issues.add(at(at(path, "containers"), i), `duplicate container "${name}"`);
    } else containers.push(name);
  });
  const common = { buildtime, runtime, containers };

  switch (form) {
    case "value": {
      const v = decode(issues, at(path, "value"), Schema.String, obj["value"]);
      return v === undefined ? undefined : { kind: "value", value: v, ...common };
    }
    case "required": {
      const v = decode(issues, at(path, "required"), Schema.Literal(true), obj["required"]);
      return v === undefined ? undefined : { kind: "required", ...common };
    }
    case "generate": {
      const kind = decode(
        issues,
        at(path, "generate"),
        Schema.Literals(["password", "base64", "uuid"]),
        obj["generate"],
      );
      const length =
        obj["length"] === undefined || obj["length"] === null
          ? 32
          : decode(
              issues,
              at(path, "length"),
              Schema.Int.check(Schema.isBetween({ minimum: 8, maximum: 256 })),
              obj["length"],
            );
      const rotation =
        obj["rotation"] === undefined || obj["rotation"] === null
          ? 0
          : decode(issues, at(path, "rotation"), NonNegativeInt, obj["rotation"]);
      if (kind === undefined || length === undefined || rotation === undefined) return undefined;
      return { kind: "generate", generate: kind, length, rotation, ...common };
    }
    case "ref": {
      const ref = decode(issues, at(path, "ref"), Schema.String, obj["ref"]);
      if (ref === undefined) return undefined;
      const error = refError(ref);
      if (error !== undefined) {
        issues.add(at(path, "ref"), error);
        return undefined;
      }
      return { kind: "ref", ref, ...common };
    }
  }
};

const parseEnv = (
  issues: Issues,
  path: string,
  value: unknown,
  allowContainers: boolean,
  reserved: ReadonlyArray<string> = [],
): Record<string, EnvVarSpec> => {
  const out: Record<string, EnvVarSpec> = {};
  const obj = readObject(issues, path, value);
  if (obj === undefined) return out;
  for (const key of Object.keys(obj).sort()) {
    if (key.startsWith("x-")) continue;
    const varPath = at(path, key);
    if (!ENV_KEY.test(key)) {
      issues.add(varPath, `invalid variable name "${key}"; use [A-Za-z_][A-Za-z0-9_]*`);
      continue;
    }
    if (reserved.includes(key)) {
      issues.add(varPath, `${key} is set by clify`);
      continue;
    }
    // null removes a variable (environment overrides); in the base file it means "not set".
    if (obj[key] === null) continue;
    const spec = parseVariable(issues, varPath, obj[key], allowContainers);
    if (spec !== undefined) out[key] = spec;
  }
  return out;
};

// ---------------------------------------------------------------------------
// Shared blocks
// ---------------------------------------------------------------------------

const parseLimits = (issues: Issues, resourcePath: string, value: unknown): Limits | undefined => {
  const path = at(resourcePath, "limits");
  const obj = readObject(issues, path, value);
  if (obj === undefined) {
    if (value === undefined || value === null) {
      issues.add(
        at(path, "memory"),
        "limits.memory is required: every container needs a memory limit",
      );
    }
    return undefined;
  }
  checkKeys(issues, path, obj, {
    accept: [
      "memory",
      "cpus",
      "memory_swap",
      "memory_reservation",
      "memory_swappiness",
      "cpuset",
      "cpu_shares",
    ],
  });
  onlyDefault(issues, path, obj, "memory_swap", ["0"], "only memory and cpus are supported");
  onlyDefault(issues, path, obj, "memory_reservation", ["0"], "only memory and cpus are supported");
  onlyDefault(issues, path, obj, "memory_swappiness", [60], "only memory and cpus are supported");
  onlyDefault(issues, path, obj, "cpu_shares", [1024], "only memory and cpus are supported");
  onlyDefault(issues, path, obj, "cpuset", [], "only memory and cpus are supported");

  let memoryMb: number | undefined;
  const memory = readString(issues, at(path, "memory"), obj["memory"]);
  if (memory === undefined) {
    if (obj["memory"] === undefined || obj["memory"] === null) {
      issues.add(
        at(path, "memory"),
        "limits.memory is required: every container needs a memory limit",
      );
    }
  } else {
    memoryMb = parseMemoryMb(memory);
    if (memoryMb === undefined) {
      issues.add(
        at(path, "memory"),
        `invalid memory "${memory}"; use the Docker format, e.g. "512m"`,
      );
    } else if (memoryMb < MIN_MEMORY_MB) {
      issues.add(at(path, "memory"), `memory must be at least ${MIN_MEMORY_MB}m`);
      memoryMb = undefined;
    }
  }
  let cpus: number | undefined;
  const cpuText = readString(issues, at(path, "cpus"), obj["cpus"]);
  if (cpuText !== undefined) {
    cpus = parseCpus(cpuText);
    if (cpus === undefined) issues.add(at(path, "cpus"), `invalid cpus "${cpuText}", e.g. "1.5"`);
    else if (cpus === 0) cpus = undefined;
  }
  return memoryMb === undefined ? undefined : { memoryMb, ...opt("cpus", cpus) };
};

const absolutePath = (issues: Issues, path: string, text: string): boolean => {
  if (!text.startsWith("/") || text.split("/").includes("..") || text.includes("\0")) {
    issues.add(path, `"${text}" must be an absolute path without ".."`);
    return false;
  }
  return true;
};

const parseStorages = (
  issues: Issues,
  path: string,
  value: unknown,
  reserved?: { readonly name: string; readonly mountPath: string },
): Array<StorageSpec> => {
  const out: Array<StorageSpec> = [];
  const obj = readObject(issues, path, value);
  if (obj === undefined) return out;
  for (const name of Object.keys(obj).sort()) {
    if (name.startsWith("x-")) continue;
    const p = at(path, name);
    if (obj[name] === null) continue;
    const entry = readObject(issues, p, obj[name]);
    if (entry === undefined) continue;
    checkKeys(issues, p, entry, {
      accept: ["mount", "preview_suffix", "external"],
      required: ["mount"],
      reasons: {
        host_path: "host paths are never mounted",
        volume_name: "volume names are derived from the resource and storage name",
      },
    });
    onlyDefault(
      issues,
      p,
      entry,
      "preview_suffix",
      [false],
      "preview deployments are not supported",
    );
    onlyDefault(issues, p, entry, "external", [false], "external volumes are not supported");
    if (!STORAGE_NAME.test(name)) {
      issues.add(p, `invalid storage name "${name}"; use lowercase a-z, 0-9 and -`);
      continue;
    }
    if (reserved !== undefined && name === reserved.name) {
      issues.add(p, `storage name "${name}" is reserved for the database data volume`);
      continue;
    }
    const mount = readString(issues, at(p, "mount"), entry["mount"]);
    if (mount === undefined || !absolutePath(issues, at(p, "mount"), mount)) continue;
    if (reserved !== undefined && mount === reserved.mountPath) {
      issues.add(at(p, "mount"), `${mount} is the database data volume`);
      continue;
    }
    if (out.some((s) => s.mountPath === mount)) {
      issues.add(at(p, "mount"), `${mount} is mounted twice`);
      continue;
    }
    out.push({ name, mountPath: mount });
  }
  return out;
};

const parseFiles = (issues: Issues, path: string, value: unknown): Array<FileSpec> => {
  const out: Array<FileSpec> = [];
  const obj = readObject(issues, path, value);
  if (obj === undefined) return out;
  for (const mountPath of Object.keys(obj).sort()) {
    const p = at(path, mountPath);
    if (obj[mountPath] === null) continue;
    const entry = readObject(issues, p, obj[mountPath]);
    if (entry === undefined) continue;
    checkKeys(issues, p, entry, {
      accept: ["content", "is_directory", "chmod", "is_host_file", "preview_suffix"],
      reasons: { chown: "file ownership follows the container's user namespace" },
    });
    onlyDefault(issues, p, entry, "is_host_file", [false], "host files are never mounted");
    onlyDefault(
      issues,
      p,
      entry,
      "preview_suffix",
      [false],
      "preview deployments are not supported",
    );
    if (!absolutePath(issues, p, mountPath)) continue;
    const content = readString(issues, at(p, "content"), entry["content"]) ?? "";
    const isDirectory = readBoolean(issues, at(p, "is_directory"), entry["is_directory"]) ?? false;
    if (isDirectory && content !== "") {
      issues.add(at(p, "content"), "a directory has no content");
    }
    let mode: number | undefined;
    const chmod = readString(issues, at(p, "chmod"), entry["chmod"]);
    if (chmod !== undefined) {
      if (/^0?[0-7]{3}$/.test(chmod)) mode = Number.parseInt(chmod, 8);
      else issues.add(at(p, "chmod"), `invalid chmod "${chmod}", e.g. "0644"`);
    }
    out.push({
      mountPath,
      content,
      ...opt("mode", mode),
      ...(isDirectory ? { isDirectory: true } : {}),
    });
  }
  return out;
};

const parseDomains = (issues: Issues, path: string, value: unknown): Array<string> => {
  const out: Array<string> = [];
  readArray(issues, path, value)?.forEach((item, i) => {
    const p = at(path, i);
    const text = readString(issues, p, item);
    if (text === undefined) return;
    let url: URL | undefined;
    try {
      url = new URL(text);
    } catch {
      url = undefined;
    }
    if (
      url === undefined ||
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.hostname === "" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      issues.add(p, `invalid domain "${text}"; use a full URL such as "https://app.example.com"`);
      return;
    }
    if (out.includes(text)) issues.add(p, `duplicate domain "${text}"`);
    else out.push(text);
  });
  return out;
};

/** Domain host names, for checking that two resources don't claim the same one. */
export const domainHost = (domain: string): string => new URL(domain).hostname;

const parseHealthTimings = (
  issues: Issues,
  path: string,
  obj: Obj,
  defaults: typeof APP_HEALTH_DEFAULTS,
) => {
  const read = (key: string, schema: typeof PositiveInt, fallback: number) =>
    obj[key] === undefined || obj[key] === null
      ? fallback
      : decode(issues, at(path, key), schema, obj[key]);
  const intervalSec = read("interval", PositiveInt, defaults.interval);
  const timeoutSec = read("timeout", PositiveInt, defaults.timeout);
  const retries = read("retries", PositiveInt, defaults.retries);
  const startPeriodSec = read("start_period", NonNegativeInt, defaults.startPeriod);
  if (
    intervalSec === undefined ||
    timeoutSec === undefined ||
    retries === undefined ||
    startPeriodSec === undefined
  ) {
    return undefined;
  }
  return { intervalSec, timeoutSec, retries, startPeriodSec };
};

const parseAppHealthCheck = (
  issues: Issues,
  path: string,
  value: unknown,
): HealthCheckSpec | undefined => {
  const obj = readObject(issues, path, value);
  if (obj === undefined) return undefined;
  checkKeys(issues, path, obj, {
    accept: [
      "enabled",
      "type",
      "command",
      "path",
      "port",
      "host",
      "method",
      "return_code",
      "scheme",
      "response_text",
      "interval",
      "timeout",
      "retries",
      "start_period",
    ],
  });
  const reason = "the check runs inside the container with wget or curl";
  onlyDefault(issues, path, obj, "host", ["localhost", "127.0.0.1"], reason);
  onlyDefault(issues, path, obj, "method", ["GET", "get"], reason);
  onlyDefault(issues, path, obj, "return_code", [200], "any 2xx status passes");
  onlyDefault(issues, path, obj, "scheme", ["http"], reason);
  onlyDefault(issues, path, obj, "response_text", [""], "response text checks are not supported");

  const enabled = readBoolean(issues, at(path, "enabled"), obj["enabled"]) ?? true;
  const type =
    obj["type"] === undefined || obj["type"] === null
      ? "http"
      : decode(issues, at(path, "type"), Schema.Literals(["http", "cmd"]), obj["type"]);
  const timings = parseHealthTimings(issues, path, obj, APP_HEALTH_DEFAULTS);
  let port: number | undefined;
  const portText = readString(issues, at(path, "port"), obj["port"]);
  if (portText !== undefined) {
    if (/^\d+$/.test(portText)) port = decode(issues, at(path, "port"), Port, Number(portText));
    else issues.add(at(path, "port"), `invalid port "${portText}"`);
  }
  const hcPath = readString(issues, at(path, "path"), obj["path"]);
  if (hcPath !== undefined && !HEALTH_PATH.test(hcPath)) {
    issues.add(at(path, "path"), `invalid health check path "${hcPath}"`);
  }
  const command = readNonEmptyString(issues, at(path, "command"), obj["command"]);
  if (type === "cmd" && command === undefined) {
    issues.add(at(path, "command"), 'a "cmd" health check needs a command');
  }
  if (!enabled || type === undefined || timings === undefined) return undefined;
  if (type === "cmd") {
    return command === undefined ? undefined : { command: ["CMD-SHELL", command], ...timings };
  }
  return { path: hcPath ?? "/", ...opt("port", port), ...timings };
};

const parseRepository = (issues: Issues, path: string, value: unknown): string | undefined => {
  const text = readString(issues, path, value);
  if (text === undefined) return undefined;
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      text,
    );
  if (match === null) {
    issues.add(
      path,
      `"${text}" must be a GitHub repository: https://github.com/owner/name or owner/name`,
    );
    return undefined;
  }
  return `${match[1]}/${match[2]}`;
};

/** "/backend/" -> "backend", "/" -> ".". */
const repoPath = (issues: Issues, path: string, text: string): string | undefined => {
  const parts = text.split("/").filter((s) => s !== "" && s !== ".");
  if (parts.includes("..") || text.includes("\\") || text.includes("\0")) {
    issues.add(path, `"${text}" must stay inside the repository`);
    return undefined;
  }
  return parts.length === 0 ? "." : parts.join("/");
};

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

const common = (issues: Issues, path: string, obj: Obj) => {
  const name = readString(issues, at(path, "name"), obj["name"]);
  readString(issues, at(path, "description"), obj["description"]);
  const server = readNonEmptyString(issues, at(path, "server"), obj["server"]);
  return { ...opt("name", name), ...opt("server", server) };
};

const noXMemory = (issues: Issues, path: string, obj: Obj): void => {
  if (obj["x-memory"] !== undefined) {
    issues.add(at(path, "x-memory"), "x-memory is only for services; use limits.memory");
  }
};

const APPLICATION_REASONS = {
  ...COMMON_REASONS,
  image: "prebuilt images are not supported; applications build from a Dockerfile",
  compose: "Docker Compose applications are not supported; use a service resource",
  docker_run_options: "custom run options are not allowed by the server policy",
  labels: "custom labels are not supported",
  network: "custom network aliases are not supported; the resource key is the alias",
  basic_auth: "proxy features are not supported; traffic goes through Cloudflare Tunnel",
  ip_allowlist: "proxy features are not supported; traffic goes through Cloudflare Tunnel",
  redirect: "proxy features are not supported; traffic goes through Cloudflare Tunnel",
  preview: "preview deployments are not supported",
  swarm: "Docker Swarm is not supported",
  additional_servers: "an application runs on one server",
  domain_port_overrides: "set the container port in ports.exposes",
  noindex_domains: "proxy features are not supported; traffic goes through Cloudflare Tunnel",
  deployment: "pre and post deployment commands are not supported",
};

const parseApplication = (
  issues: Issues,
  path: string,
  key: string,
  obj: Obj,
): ApplicationResource | undefined => {
  checkKeys(issues, path, obj, {
    accept: [
      "type",
      "name",
      "description",
      "server",
      "source",
      "build",
      "domains",
      "ports",
      "env",
      "health_check",
      "limits",
      "storages",
      "files",
      "restart",
    ],
    reasons: APPLICATION_REASONS,
  });
  noXMemory(issues, path, obj);
  const base = common(issues, path, obj);

  const sourcePath = at(path, "source");
  const source = readObject(issues, sourcePath, obj["source"]) ?? {};
  const githubOnly = "GitHub, through the GitHub App, is the only supported source";
  checkKeys(issues, sourcePath, source, {
    accept: ["repository", "branch", "github_app"],
    reasons: {
      commit: "pinned commits are not supported; the environment's branch is deployed",
      gitlab_app: githubOnly,
      gitea_app: githubOnly,
      deploy_key: githubOnly,
      https_username: githubOnly,
      ssh_known_hosts: githubOnly,
    },
  });
  const repository = parseRepository(issues, at(sourcePath, "repository"), source["repository"]);
  const branch = readNonEmptyString(issues, at(sourcePath, "branch"), source["branch"]);
  const githubApp = readNonEmptyString(issues, at(sourcePath, "github_app"), source["github_app"]);

  const buildPath = at(path, "build");
  const build = readObject(issues, buildPath, obj["build"]);
  let buildSpec: ApplicationResource["build"] | undefined;
  if (build === undefined) {
    if (obj["build"] === undefined || obj["build"] === null) {
      issues.add(at(buildPath, "pack"), 'build.pack is required and must be "dockerfile"');
    }
  } else {
    const packOnly = 'only the "dockerfile" build pack is supported';
    checkKeys(issues, buildPath, build, {
      accept: ["pack", "dockerfile_location", "base_directory"],
      reasons: {
        dockerfile: "inline Dockerfiles are not supported; commit it and set dockerfile_location",
        dockerfile_target: "build targets are not supported",
        static_image: packOnly,
        install_command: packOnly,
        build_command: packOnly,
        start_command: packOnly,
        publish_directory: packOnly,
        nginx_configuration: packOnly,
        watch_paths: "watch paths are not supported; every push to the branch deploys",
        compose_location: "Docker Compose applications are not supported; use a service resource",
        compose_start_command: "Docker Compose applications are not supported",
        compose_build_command: "Docker Compose applications are not supported",
      },
    });
    const pack = readString(issues, at(buildPath, "pack"), build["pack"]);
    if (pack === undefined) {
      if (build["pack"] === undefined || build["pack"] === null) {
        issues.add(at(buildPath, "pack"), 'build.pack is required and must be "dockerfile"');
      }
    } else if (pack !== "dockerfile") {
      issues.add(at(buildPath, "pack"), `build pack "${pack}" is not supported; use "dockerfile"`);
    }
    const baseDir =
      readString(issues, at(buildPath, "base_directory"), build["base_directory"]) ?? "/";
    const location =
      readString(issues, at(buildPath, "dockerfile_location"), build["dockerfile_location"]) ??
      "/Dockerfile";
    const context = repoPath(issues, at(buildPath, "base_directory"), baseDir);
    const file = repoPath(issues, at(buildPath, "dockerfile_location"), location);
    if (file === ".") issues.add(at(buildPath, "dockerfile_location"), "must name a file");
    if (pack === "dockerfile" && context !== undefined && file !== undefined && file !== ".") {
      // Upstream: dockerfile_location is relative to base_directory.
      buildSpec = {
        pack: "dockerfile",
        context,
        dockerfile: context === "." ? file : `${context}/${file}`,
      };
    }
  }

  const domains = parseDomains(issues, at(path, "domains"), obj["domains"]);

  const portsPath = at(path, "ports");
  const ports = readObject(issues, portsPath, obj["ports"]) ?? {};
  checkKeys(issues, portsPath, ports, {
    accept: ["exposes", "mappings"],
  });
  onlyDefault(
    issues,
    portsPath,
    ports,
    "mappings",
    [""],
    "public port mappings are not supported; traffic goes through Cloudflare Tunnel",
  );
  const exposes: Array<number> = [];
  const exposesText = readString(issues, at(portsPath, "exposes"), ports["exposes"]);
  if (exposesText !== undefined) {
    for (const part of exposesText
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")) {
      const n = /^\d+$/.test(part) ? Number(part) : Number.NaN;
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        issues.add(at(portsPath, "exposes"), `invalid port "${part}"`);
      } else if (!exposes.includes(n)) exposes.push(n);
    }
  }
  if (domains.length > 0 && exposes.length === 0) {
    issues.add(at(portsPath, "exposes"), "an application with domains needs ports.exposes");
  }

  const env = parseEnv(issues, at(path, "env"), obj["env"], false);
  const healthCheck = parseAppHealthCheck(issues, at(path, "health_check"), obj["health_check"]);
  if (healthCheck?.path !== undefined && healthCheck.port === undefined && exposes.length === 0) {
    issues.add(
      at(at(path, "health_check"), "port"),
      "an HTTP health check needs a port or ports.exposes",
    );
  }
  const limits = parseLimits(issues, path, obj["limits"]);
  const storages = parseStorages(issues, at(path, "storages"), obj["storages"]);
  const files = parseFiles(issues, at(path, "files"), obj["files"]);
  for (const f of files) {
    if (storages.some((s) => s.mountPath === f.mountPath)) {
      issues.add(at(at(path, "files"), f.mountPath), `${f.mountPath} is also a storage mount`);
    }
  }

  const restartPath = at(path, "restart");
  const restartObj = readObject(issues, restartPath, obj["restart"]);
  let restart: ApplicationResource["restart"] = "always";
  if (restartObj !== undefined) {
    checkKeys(issues, restartPath, restartObj, { accept: ["max_count"] });
    const max =
      restartObj["max_count"] === undefined || restartObj["max_count"] === null
        ? undefined
        : decode(issues, at(restartPath, "max_count"), NonNegativeInt, restartObj["max_count"]);
    if (max !== undefined) restart = max === 0 ? "no" : "on-failure";
  }

  if (buildSpec === undefined || limits === undefined) return undefined;
  return {
    type: "application",
    key,
    ...base,
    source: {
      ...opt("githubApp", githubApp),
      ...opt("repository", repository),
      ...opt("branch", branch),
    },
    build: buildSpec,
    domains,
    exposes,
    env,
    ...opt("healthCheck", healthCheck),
    limits,
    storages,
    files,
    restart,
  };
};

const SERVICE_OVERRIDE_REASON = "only domains can be set per Compose service";

const parseService = (
  issues: Issues,
  path: string,
  key: string,
  obj: Obj,
): ServiceResource | undefined => {
  checkKeys(issues, path, obj, {
    accept: ["type", "name", "description", "server", "template", "compose", "services", "env"],
    reasons: {
      ...COMMON_REASONS,
      connect_to_docker_network: "services only join their environment network",
    },
  });
  const base = common(issues, path, obj);
  const template = readNonEmptyString(issues, at(path, "template"), obj["template"]);
  const compose = readNonEmptyString(issues, at(path, "compose"), obj["compose"]);
  if (template !== undefined && !TEMPLATE_SLUG.test(template)) {
    issues.add(at(path, "template"), `invalid template slug "${template}"`);
  }
  const hasTemplate = obj["template"] !== undefined && obj["template"] !== null;
  const hasCompose = obj["compose"] !== undefined && obj["compose"] !== null;
  if (hasTemplate === hasCompose) {
    issues.add(path, "a service needs exactly one of template and compose");
  }

  const services: Record<string, { readonly domains: ReadonlyArray<string> }> = {};
  const servicesPath = at(path, "services");
  const servicesObj = readObject(issues, servicesPath, obj["services"]) ?? {};
  for (const name of Object.keys(servicesObj).sort()) {
    if (name.startsWith("x-")) continue;
    const p = at(servicesPath, name);
    if (servicesObj[name] === null) continue;
    if (!COMPOSE_SERVICE.test(name)) {
      issues.add(p, `invalid Compose service name "${name}"`);
      continue;
    }
    const entry = readObject(issues, p, servicesObj[name]);
    if (entry === undefined) continue;
    checkKeys(issues, p, entry, {
      accept: ["domains"],
      reasons: Object.fromEntries(
        [
          "custom_type",
          "description",
          "domain_port_overrides",
          "exclude_from_status",
          "human_name",
          "is_force_https_enabled",
          "is_gzip_enabled",
          "is_include_timestamps",
          "is_log_drain_enabled",
          "is_permanent_redirect_enabled",
          "is_public",
          "is_stripprefix_enabled",
          "max_restart_count",
          "noindex_domains",
          "public_port",
          "public_port_timeout",
          "redirect",
          "traefik_certificate_resolver",
        ].map((k) => [k, SERVICE_OVERRIDE_REASON]),
      ),
    });
    services[name] = { domains: parseDomains(issues, at(p, "domains"), entry["domains"]) };
  }

  const env = parseEnv(issues, at(path, "env"), obj["env"], true);

  const memPath = at(path, "x-memory");
  const memObj = readObject(issues, memPath, obj["x-memory"]);
  let defaultMb: number | undefined;
  const perService: Record<string, number> = {};
  if (memObj === undefined) {
    if (obj["x-memory"] === undefined || obj["x-memory"] === null) {
      issues.add(
        at(memPath, "default"),
        'x-memory.default is required: every container needs a memory limit, e.g. { "default": "256m" }',
      );
    }
  } else {
    if (memObj["default"] === undefined || memObj["default"] === null) {
      issues.add(at(memPath, "default"), 'x-memory.default is required, e.g. "256m"');
    }
    for (const name of Object.keys(memObj).sort()) {
      const p = at(memPath, name);
      if (memObj[name] === null) continue;
      if (name !== "default" && !COMPOSE_SERVICE.test(name)) {
        issues.add(p, `invalid Compose service name "${name}"`);
        continue;
      }
      const text = readString(issues, p, memObj[name]);
      if (text === undefined) continue;
      const mb = parseMemoryMb(text);
      if (mb === undefined) {
        issues.add(p, `invalid memory "${text}"; use the Docker format, e.g. "512m"`);
      } else if (mb < MIN_MEMORY_MB) {
        issues.add(p, `memory must be at least ${MIN_MEMORY_MB}m`);
      } else if (name === "default") defaultMb = mb;
      else perService[name] = mb;
    }
  }

  if (defaultMb === undefined || hasTemplate === hasCompose) return undefined;
  return {
    type: "service",
    key,
    ...base,
    ...opt("template", template),
    ...opt("compose", compose),
    services,
    env,
    memory: { defaultMb, perService },
  };
};

const parseBackups = (issues: Issues, path: string, value: unknown): Array<BackupSpec> => {
  const out: Array<BackupSpec> = [];
  readArray(issues, path, value)?.forEach((item, i) => {
    const p = at(path, i);
    const entry = readObject(issues, p, item);
    if (entry === undefined) {
      if (item === null) issues.add(p, "Expected an object");
      return;
    }
    const retentionOnly = "only retention_s3_amount is supported";
    checkKeys(issues, p, entry, {
      accept: [
        "frequency",
        "s3_storage",
        "retention_s3_amount",
        "enabled",
        "save_s3",
        "disable_local_backup",
        "dump_all",
        "description",
      ],
      required: ["frequency", "s3_storage"],
      reasons: {
        databases: "the configured database is always the one backed up",
        timeout: "backup timeouts are not supported",
        retention_local_amount: "clify keeps no local backups",
        retention_local_days: "clify keeps no local backups",
        retention_local_max_storage: "clify keeps no local backups",
        retention_s3_days: retentionOnly,
        retention_s3_max_storage: retentionOnly,
        missing_backup_notification_days: "missing backup notifications are not supported",
      },
    });
    onlyDefault(issues, p, entry, "save_s3", [true], "backups always go to S3");
    onlyDefault(
      issues,
      p,
      entry,
      "disable_local_backup",
      [true],
      "clify keeps no local backups; set it to true or leave it out",
    );
    onlyDefault(
      issues,
      p,
      entry,
      "dump_all",
      [false],
      "the configured database is always the one backed up",
    );
    readString(issues, at(p, "description"), entry["description"]);
    const enabled = readBoolean(issues, at(p, "enabled"), entry["enabled"]) ?? true;
    const frequency = readNonEmptyString(issues, at(p, "frequency"), entry["frequency"]);
    if (frequency !== undefined && !validFrequency(frequency)) {
      issues.add(
        at(p, "frequency"),
        `invalid frequency "${frequency}"; use hourly, daily, weekly or a 5-field cron expression`,
      );
    }
    const s3Storage = readNonEmptyString(issues, at(p, "s3_storage"), entry["s3_storage"]);
    const retention =
      entry["retention_s3_amount"] === undefined || entry["retention_s3_amount"] === null
        ? 0
        : decode(
            issues,
            at(p, "retention_s3_amount"),
            NonNegativeInt,
            entry["retention_s3_amount"],
          );
    if (!enabled || frequency === undefined || s3Storage === undefined || retention === undefined) {
      return;
    }
    out.push({ frequency, s3Storage, retention });
  });
  return out;
};

export const validFrequency = (text: string): boolean => {
  if (text === "hourly" || text === "daily" || text === "weekly") return true;
  const fields = text.trim().split(/\s+/);
  return fields.length === 5 && fields.every((f) => CRON_FIELD.test(f));
};

const parseDatabase = (
  issues: Issues,
  path: string,
  key: string,
  type: "postgresql" | "redis",
  obj: Obj,
): DatabaseResource | undefined => {
  const pg = type === "postgresql";
  checkKeys(issues, path, obj, {
    accept: [
      "type",
      "name",
      "description",
      "server",
      "image",
      "backups",
      "env",
      "health_check",
      "limits",
      "storages",
      "config",
      "ports",
      "public",
      "ssl",
      ...(pg ? ["credentials", "init_scripts"] : []),
    ],
    reasons: {
      ...COMMON_REASONS,
      docker_run_options: "custom run options are not allowed by the server policy",
      files: "file mounts are not supported for databases; use config or init_scripts",
      credentials: "Redis has no credentials; the password is generated",
      init_scripts: "init_scripts are only for postgresql",
    },
  });
  noXMemory(issues, path, obj);
  const base = common(issues, path, obj);

  for (const [k, reason] of [
    [
      "ports",
      "public port mappings are not supported; apps reach databases on the environment network",
    ],
    [
      "public",
      "public databases are not supported; apps reach databases on the environment network",
    ],
    ["ssl", "database SSL is not supported; traffic stays on the environment network"],
  ] as const) {
    const sub = readObject(issues, at(path, k), obj[k]);
    if (sub === undefined) continue;
    for (const [field, value] of Object.entries(sub)) {
      const isDefault = value === null || value === false || (field === "mappings" && value === "");
      if (!isDefault && !field.startsWith("x-")) {
        issues.add(at(at(path, k), field), `"${k}.${field}" is not supported: ${reason}`);
      }
    }
  }

  const image = readNonEmptyString(issues, at(path, "image"), obj["image"]);
  if (image !== undefined && !IMAGE_REF.test(image)) {
    issues.add(at(path, "image"), `invalid image "${image}"`);
  }

  let credentials = { user: "default", database: "0" };
  if (pg) {
    const credPath = at(path, "credentials");
    const cred = readObject(issues, credPath, obj["credentials"]) ?? {};
    checkKeys(issues, credPath, cred, {
      accept: ["user", "database"],
      reasons: { password: "the password is always generated and stored" },
    });
    const user = readNonEmptyString(issues, at(credPath, "user"), cred["user"]) ?? "postgres";
    const database =
      readNonEmptyString(issues, at(credPath, "database"), cred["database"]) ?? "postgres";
    if (!DB_IDENTIFIER.test(user)) issues.add(at(credPath, "user"), `invalid user "${user}"`);
    if (!DB_IDENTIFIER.test(database)) {
      issues.add(at(credPath, "database"), `invalid database "${database}"`);
    }
    credentials = { user, database };
  }

  const backups = parseBackups(issues, at(path, "backups"), obj["backups"]);
  const env = parseEnv(issues, at(path, "env"), obj["env"], false, RESERVED_ENV[type]);

  const hcPath = at(path, "health_check");
  const hc = readObject(issues, hcPath, obj["health_check"]);
  let healthCheck: HealthCheckSpec | undefined;
  let healthCheckEnabled = true;
  if (hc !== undefined) {
    checkKeys(issues, hcPath, hc, {
      accept: ["enabled", "interval", "timeout", "retries", "start_period"],
    });
    healthCheckEnabled = readBoolean(issues, at(hcPath, "enabled"), hc["enabled"]) ?? true;
    healthCheck = parseHealthTimings(issues, hcPath, hc, DB_HEALTH_DEFAULTS);
  }

  const limits = parseLimits(issues, path, obj["limits"]);
  const storages = parseStorages(issues, at(path, "storages"), obj["storages"], {
    name: "data",
    mountPath: DATA_PATHS[type],
  });

  const configPath = at(path, "config");
  const config = readObject(issues, configPath, obj["config"]);
  let configFile: string | undefined;
  if (config !== undefined) {
    checkKeys(issues, configPath, config, {
      accept: ["file"],
      reasons: {
        initdb_args: "custom initdb arguments are not supported",
        host_auth_method: "the authentication method is fixed (password)",
      },
    });
    configFile = readString(issues, at(configPath, "file"), config["file"]);
  }

  const initScripts: Array<{ filename: string; content: string }> = [];
  if (pg) {
    readArray(issues, at(path, "init_scripts"), obj["init_scripts"])?.forEach((item, i) => {
      const content = readString(issues, at(at(path, "init_scripts"), i), item);
      if (content !== undefined) {
        initScripts.push({ filename: `${String(i + 1).padStart(2, "0")}-init.sql`, content });
      }
    });
  }

  if (limits === undefined) return undefined;
  return {
    type,
    key,
    ...base,
    ...opt("image", image),
    credentials,
    backups,
    env,
    ...opt("healthCheck", healthCheck),
    ...(healthCheckEnabled ? {} : { healthCheckEnabled: false }),
    limits,
    storages,
    ...opt("config", configFile),
    initScripts,
  };
};

/** Validates one raw resource. Returns undefined when it has issues (they are in `issues`). */
export const parseResource = (
  issues: Issues,
  path: string,
  key: string,
  value: unknown,
): Resource | undefined => {
  if (!RESOURCE_KEY.test(key)) {
    issues.add(path, resourceKeyMessage);
    return undefined;
  }
  const obj = readObject(issues, path, value);
  if (obj === undefined) return undefined;
  const type = obj["type"];
  if (type === undefined || type === null) {
    issues.add(at(path, "type"), '"type" is required');
    return undefined;
  }
  if (typeof type !== "string") {
    issues.add(at(path, "type"), "Expected a string");
    return undefined;
  }
  const before = issues.list.length;
  let resource: Resource | undefined;
  switch (type) {
    case "application":
      resource = parseApplication(issues, path, key, obj);
      break;
    case "service":
      resource = parseService(issues, path, key, obj);
      break;
    case "postgresql":
    case "redis":
      resource = parseDatabase(issues, path, key, type, obj);
      break;
    default:
      issues.add(
        at(path, "type"),
        UPSTREAM_DATABASES.includes(type) || type === "sqlite"
          ? `"${type}" resources are not supported; use ${SUPPORTED_TYPES.join(", ")}`
          : `unknown resource type "${type}"; use ${SUPPORTED_TYPES.join(", ")}`,
      );
      return undefined;
  }
  return issues.list.length === before ? resource : undefined;
};
