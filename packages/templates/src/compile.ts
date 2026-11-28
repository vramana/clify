/** Compose (after analysis) -> one protocol `Group` of kind `service`. */
import { Group, type Name } from "@clify/protocol";
import { Clock, Effect, Schema } from "effect";
import { type ComposeModel, loadModel, type ServiceModel } from "./analyze.ts";
import {
  commandArgs,
  type ComposeHealthcheck,
  environmentEntries,
  parseDuration,
  parseMemoryMb,
  parseShortVolume,
  scalarString,
  volumeSourceKind,
} from "./compose.ts";
import { TemplateError } from "./error.ts";
import { bareReferenceDefaults, interpolate, RequiredVariableError } from "./interpolate.ts";
import {
  type Generate,
  generateMagic,
  parseMagic,
  serviceForIdentifier,
  supabaseJwt,
} from "./magic.ts";
import { joinName, sanitizeName, sanitizeServiceNames } from "./names.ts";

type Container = Group["containers"][number];
type Mount = Container["mounts"][number];
type FileMount = Container["files"][number];

export interface CompileInput {
  readonly groupId: Name;
  readonly resourceKey: Name;
  readonly envNetwork: Name;
  readonly revision: string;
  readonly compose: string;
  readonly defaultPort?: number;
  readonly slug?: string;
  readonly stored: Readonly<Record<string, string>>;
  readonly domains: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly env: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly secretEnv: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly memory: {
    readonly defaultMb: number;
    readonly perService: Readonly<Record<string, number>>;
  };
  readonly hostPort: (service: string, containerPort: number) => number;
  readonly generate: Generate;
}

export interface Route {
  readonly hostname: string;
  readonly service: string;
  readonly containerPort: number;
  readonly hostPort: number;
  /** Path prefix for path-routed templates (e.g. Appwrite's `/v1`). Absent = whole host. */
  readonly path?: string;
}

export interface CompileOutput {
  readonly group: Group;
  readonly generated: Readonly<Record<string, string>>;
  readonly routes: ReadonlyArray<Route>;
}

const DATABASE_IMAGE =
  /^(postgres|postgresql|postgis|pgvector|timescaledb|mysql|mariadb|mongo|mongodb|redis|redis-stack|redis-stack-server|valkey|keydb|clickhouse|clickhouse-server)$/;

/** Base image name without registry, tag or digest: `ghcr.io/a/postgres:16` -> `postgres`. */
const imageBase = (image: string): string => {
  const noDigest = image.split("@")[0]!;
  const last = noDigest.slice(noDigest.lastIndexOf("/") + 1);
  return last.split(":")[0]!.toLowerCase();
};

export const isDatabaseImage = (image: string): boolean => DATABASE_IMAGE.test(imageBase(image));

interface ParsedDomain {
  readonly origin: string;
  readonly host: string;
  readonly port?: number;
  /** Path without trailing slash, "" for the root. */
  readonly path: string;
}

const parseDomain = (raw: string): ParsedDomain | null => {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  const path = u.pathname.replace(/\/+$/, "");
  return {
    origin: `${u.protocol}//${u.hostname}`,
    host: u.hostname,
    path,
    ...(u.port === "" ? {} : { port: Number(u.port) }),
  };
};

const withPath = (base: string, path: string | undefined): string =>
  path === undefined || base.endsWith(path) ? base : `${base}${path}`;

const RESTART: Record<string, Container["restart"]> = {
  always: "always",
  "unless-stopped": "always",
  "on-failure": "on-failure",
  no: "no",
  false: "no",
};

const truthy = (v: unknown) => v === true || v === "true" || v === 1 || v === "1";

const toBase64 = (s: string): string => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};

class Resolver {
  readonly generated: Record<string, string> = {};
  private readonly bareDefaults: ReadonlyMap<string, string>;
  private readonly memo = new Map<string, { value: string | undefined; secret: boolean }>();
  /** Set when the last interpolation read a secret value. */
  touchedSecret = false;

  constructor(
    readonly input: CompileInput,
    private readonly model: ComposeModel,
    private readonly containerNames: ReadonlyMap<string, string>,
    readonly precomputed: Map<string, string>,
  ) {
    this.bareDefaults = bareReferenceDefaults(input.compose);
  }

  private readonly serviceNames = () => this.model.services.map((s) => s.name);

  private domainFor(service: string | undefined): ParsedDomain | undefined {
    const raw = service === undefined ? undefined : this.input.domains[service]?.[0];
    return raw === undefined ? undefined : (parseDomain(raw) ?? undefined);
  }

  private user(service: string, name: string): { value: string; secret: boolean } | undefined {
    const { env, secretEnv } = this.input;
    const secret = secretEnv[service]?.[name] ?? secretEnv["*"]?.[name];
    if (secret !== undefined) return { value: secret, secret: true };
    const plain = env[service]?.[name] ?? env["*"]?.[name];
    return plain === undefined ? undefined : { value: plain, secret: false };
  }

  private magic(name: string): { value: string | undefined; secret: boolean } | undefined {
    const cached = this.memo.get(name);
    if (cached !== undefined) return cached;
    const magic = parseMagic(name);
    let result: { value: string | undefined; secret: boolean } | undefined;
    if (magic === null) {
      result = undefined;
    } else if (magic.kind === "url" || magic.kind === "fqdn") {
      const key = magic.port === undefined ? magic.identifier : `${magic.identifier}_${magic.port}`;
      const decl = this.model.urlOwners.get(key) ?? this.model.urlOwners.get(magic.identifier);
      const owner = decl?.service ?? serviceForIdentifier(magic.identifier, this.serviceNames());
      const domain = this.domainFor(owner);
      if (domain === undefined) {
        result = { value: undefined, secret: false };
      } else {
        const path = domain.path === "" ? decl?.path : domain.path;
        // Coolify appends `:<port>` to SERVICE_URL_X_<PORT>, naming the container port its
        // proxy targets. Behind the tunnel the public URL never has a port, so templates
        // that read the suffixed form (docmost's APP_URL) get the address users can reach.
        const base = magic.kind === "url" ? domain.origin : domain.host;
        result = { value: withPath(base, path), secret: false };
      }
    } else if (magic.kind === "secret" || magic.kind === "user") {
      let value = this.input.stored[name];
      if (value === undefined) {
        value = generateMagic(magic, this.input.generate);
        this.generated[name] = value;
      }
      result = { value, secret: magic.kind === "secret" };
    } else if (magic.kind === "supabase") {
      result = { value: this.precomputed.get(name), secret: true };
    } else {
      const svc = serviceForIdentifier(magic.identifier, this.serviceNames());
      result = {
        value: svc === undefined ? undefined : this.containerNames.get(svc),
        secret: false,
      };
    }
    if (result !== undefined) this.memo.set(name, result);
    return result;
  }

  lookup(service: string, name: string): string | undefined {
    const found = this.user(service, name) ?? this.magic(name) ?? this.coolify(service, name);
    if (found?.secret === true && found.value !== undefined) this.touchedSecret = true;
    return found === undefined ? this.bareDefaults.get(name) : found.value;
  }

  private coolify(service: string, name: string): { value: string; secret: false } | undefined {
    const domains = (this.input.domains[service] ?? []).flatMap((d) => parseDomain(d) ?? []);
    switch (name) {
      case "COOLIFY_RESOURCE_UUID":
        return { value: this.input.groupId, secret: false };
      case "COOLIFY_CONTAINER_NAME":
        return { value: this.containerNames.get(service) ?? service, secret: false };
      case "COOLIFY_URL":
        return domains.length === 0
          ? undefined
          : { value: domains.map((d) => d.origin + d.path).join(","), secret: false };
      case "COOLIFY_FQDN":
        return domains.length === 0
          ? undefined
          : { value: domains.map((d) => d.host).join(","), secret: false };
      default:
        return undefined;
    }
  }

  /** Interpolates `s` for `service`; reports whether a secret went into the result. */
  interpolate(service: string, s: string): { value: string; secret: boolean } {
    this.touchedSecret = false;
    const value = interpolate(s, (n) => this.lookup(service, n));
    return { value, secret: this.touchedSecret };
  }
}

const fail = (message: string, subject?: string) =>
  new TemplateError(subject === undefined ? { message } : { message, subject });

const buildHealthcheck = (
  hc: ComposeHealthcheck | null | undefined,
  str: (s: string) => string,
): Container["healthcheck"] | undefined => {
  if (hc == null || hc.disable === true || hc.test == null) return undefined;
  const test =
    typeof hc.test === "string"
      ? ["CMD-SHELL", str(hc.test)]
      : hc.test.map((t) => str(scalarString(t)));
  if (test.length === 0 || test[0] === "NONE") return undefined;
  const seconds = (v: string | number | boolean | null | undefined, dflt: number) =>
    v == null ? dflt : (parseDuration(typeof v === "string" ? str(v) : v) ?? dflt);
  const retries = hc.retries == null ? 3 : Number(str(scalarString(hc.retries)));
  return {
    test,
    intervalSec: Math.max(1, seconds(hc.interval, 30)),
    timeoutSec: Math.max(1, seconds(hc.timeout, 30)),
    retries: Number.isInteger(retries) && retries > 0 ? retries : 3,
    startPeriodSec: Math.max(0, seconds(hc.start_period, 0)),
  };
};

interface ContainerVolumes {
  readonly mounts: Array<Mount>;
  readonly files: Array<FileMount>;
}

const containerVolumes = (
  svc: ServiceModel,
  groupId: string,
  str: (s: string) => string,
  volumes: Set<string>,
): ContainerVolumes => {
  const mounts: Array<Mount> = [];
  const files: Array<FileMount> = [];
  const volumeFor = (key: string) => {
    const name = joinName(groupId, sanitizeName(key));
    volumes.add(name);
    return name as Name;
  };
  const relativeKey = (source: string) => source.replace(/^\.\/+/, "").replace(/^\.$/, "root");
  for (const v of svc.spec.volumes ?? []) {
    if (typeof v === "string") {
      const parsed = parseShortVolume(str(v));
      const { source, target, readOnly } = parsed;
      if (source === undefined) {
        mounts.push({ volume: volumeFor(`${svc.name}-${target}`), target, readOnly });
        continue;
      }
      const kind = volumeSourceKind(source);
      if (kind === "absolute") continue; // allowed host files and optional sockets are dropped
      const key = kind === "named" ? source : relativeKey(source);
      mounts.push({ volume: volumeFor(key), target, readOnly });
      continue;
    }
    const target = v.target == null ? undefined : str(v.target);
    if (target === undefined) continue;
    const source = v.source == null ? undefined : str(v.source);
    const type =
      v.type ?? (source !== undefined && volumeSourceKind(source) !== "named" ? "bind" : "volume");
    const readOnly = v.read_only === true;
    if (type === "tmpfs") continue;
    if (v.content != null) {
      files.push({
        target,
        contentBase64: toBase64(scalarString(v.content)),
        isDirectory: false,
        mode: 0o644,
      });
      continue;
    }
    if (source === undefined) {
      mounts.push({ volume: volumeFor(`${svc.name}-${target}`), target, readOnly });
      continue;
    }
    const kind = volumeSourceKind(source);
    // Absolute sources left after analysis are allowed host files or optional sockets: dropped.
    if (kind === "absolute") continue;
    const isDirectory = v.is_directory ?? v.isDirectory ?? true;
    if (type === "bind" && !isDirectory) {
      files.push({ target, contentBase64: "", isDirectory: false, mode: 0o644 });
      continue;
    }
    mounts.push({
      volume: volumeFor(kind === "named" ? source : relativeKey(source)),
      target,
      readOnly,
    });
  }
  return { mounts, files };
};

const precomputeSupabase = Effect.fnUntraced(function* (
  compose: string,
  resolver: Resolver,
  firstService: string,
) {
  const names = new Set(compose.match(/SERVICE_SUPABASE(?:ANON|SERVICE)_[A-Za-z0-9_]+/g) ?? []);
  if (names.size === 0) return;
  const now = yield* Clock.currentTimeMillis;
  for (const name of names) {
    const stored = resolver.input.stored[name];
    if (stored !== undefined) {
      resolver.precomputed.set(name, stored);
      continue;
    }
    const secret = resolver.lookup(firstService, "SERVICE_PASSWORD_JWT");
    if (secret === undefined) continue;
    const role = name.startsWith("SERVICE_SUPABASEANON_") ? "anon" : "service_role";
    const jwt = yield* Effect.promise(() => supabaseJwt(role, secret, now));
    resolver.precomputed.set(name, jwt);
    resolver.generated[name] = jwt;
  }
});

const decodeGroup = Schema.decodeUnknownEffect(Group);

export const compile = Effect.fnUntraced(function* (
  input: CompileInput,
): Effect.fn.Return<CompileOutput, TemplateError> {
  const options = input.slug === undefined ? {} : { slug: input.slug };
  const model = yield* loadModel(input.compose, input.defaultPort, options);
  if (model.unsupported.length > 0) {
    return yield* fail(
      `not supported under the server policy: ${model.unsupported.join("; ")}`,
      input.slug,
    );
  }
  const containerNames = sanitizeServiceNames(model.services.map((s) => s.name));
  const resolver = new Resolver(input, model, containerNames, new Map());
  yield* precomputeSupabase(input.compose, resolver, model.services[0]!.name);

  const volumes = new Set<string>();
  const containers: Array<Container> = [];
  const mountsByService = new Map<string, ContainerVolumes>();
  const routes: Array<Route> = [];

  for (const svc of model.services) {
    const name = containerNames.get(svc.name)!;
    const spec = svc.spec;
    const str = (s: string) => resolver.interpolate(svc.name, s).value;
    const env: Record<string, string> = {};
    const secretEnv: Record<string, string> = {};
    const put = (key: string, value: string, secret: boolean) => {
      delete env[key];
      delete secretEnv[key];
      (secret ? secretEnv : env)[key] = value;
    };
    yield* Effect.try({
      try: () => {
        for (const [key, raw] of environmentEntries(spec.environment)) {
          if (key === "" || key.startsWith("SERVICE_FQDN_")) continue;
          const magic = parseMagic(key);
          const isUrlKey = magic !== null && magic.kind === "url";
          if (raw === null || isUrlKey) {
            resolver.touchedSecret = false;
            const value = resolver.lookup(svc.name, key);
            if (value !== undefined) put(key, value, resolver.touchedSecret);
            continue;
          }
          const { value, secret } = resolver.interpolate(svc.name, raw);
          put(key, value, secret);
        }
      },
      catch: (e) =>
        e instanceof RequiredVariableError
          ? fail(e.message, svc.name)
          : fail(`environment: ${String(e)}`, svc.name),
    });
    for (const scope of ["*", svc.name]) {
      for (const [k, v] of Object.entries(input.env[scope] ?? {})) put(k, v, false);
      for (const [k, v] of Object.entries(input.secretEnv[scope] ?? {})) put(k, v, true);
    }

    const evaluated = yield* Effect.try({
      try: () => {
        const cmd = (v: string | ReadonlyArray<string | number | boolean>) =>
          typeof v === "string" ? commandArgs(str(v)) : v.map((a) => str(scalarString(a)));
        return {
          image: spec.image == null ? "" : str(scalarString(spec.image)),
          entrypoint: spec.entrypoint == null ? undefined : cmd(spec.entrypoint),
          command: spec.command == null ? undefined : cmd(spec.command),
          workingDir: spec.working_dir == null ? undefined : str(scalarString(spec.working_dir)),
          user: spec.user == null ? undefined : str(scalarString(spec.user)),
          healthcheck: buildHealthcheck(spec.healthcheck, str),
          vols: containerVolumes(svc, input.groupId, str, volumes),
          memory: spec.deploy?.resources?.limits?.memory ?? spec.mem_limit ?? undefined,
          cpus: spec.deploy?.resources?.limits?.cpus ?? spec.cpus ?? undefined,
        };
      },
      catch: (e) =>
        e instanceof RequiredVariableError ? fail(e.message, svc.name) : fail(String(e), svc.name),
    });
    mountsByService.set(svc.name, evaluated.vols);

    let memoryMaxMb = input.memory.perService[svc.name] ?? input.memory.defaultMb;
    if (evaluated.memory != null) {
      const mb = parseMemoryMb(
        typeof evaluated.memory === "string" ? str(evaluated.memory) : evaluated.memory,
      );
      if (mb === null || mb <= 0) {
        return yield* fail(`cannot read memory limit ${String(evaluated.memory)}`, svc.name);
      }
      memoryMaxMb = mb;
    }
    const cpus = evaluated.cpus == null ? undefined : Number(str(scalarString(evaluated.cpus)));

    const dependsOn: Array<Container["dependsOn"][number]> = [];
    const deps = spec.depends_on;
    const depEntries: Array<readonly [string, string | undefined]> =
      deps == null
        ? []
        : Array.isArray(deps)
          ? (deps as ReadonlyArray<string>).map((d) => [d, undefined] as const)
          : Object.entries(
              deps as Record<string, { readonly condition?: string | null } | null>,
            ).map(([d, v]) => [d, v?.condition ?? undefined] as const);
    for (const [dep, condition] of depEntries) {
      const target = containerNames.get(dep);
      if (target === undefined) {
        return yield* fail(`depends on unknown service ${dep}`, svc.name);
      }
      dependsOn.push({
        name: target as Name,
        condition: condition === "service_healthy" ? "healthy" : "started",
      });
    }

    const restartRaw = spec.restart == null ? "unless-stopped" : scalarString(spec.restart);
    const restart = RESTART[restartRaw.split(":")[0]!] ?? "always";

    const ports = svc.httpPorts.map((containerPort) => ({
      containerPort,
      hostPort: input.hostPort(svc.name, containerPort),
    }));

    for (const raw of input.domains[svc.name] ?? []) {
      const domain = parseDomain(raw);
      if (domain === null) return yield* fail(`invalid domain ${raw}`, svc.name);
      const binding =
        domain.port === undefined ? ports[0] : ports.find((p) => p.containerPort === domain.port);
      if (binding === undefined) {
        return yield* fail(
          domain.port === undefined
            ? `has a domain (${raw}) but no HTTP port`
            : `domain ${raw} names port ${domain.port}, which is not an HTTP port of this service`,
          svc.name,
        );
      }
      const path = domain.path !== "" ? domain.path : svc.paths.get(binding.containerPort);
      routes.push({
        hostname: domain.host,
        service: svc.name,
        containerPort: binding.containerPort,
        hostPort: binding.hostPort,
        ...(path === undefined ? {} : { path }),
      });
    }

    containers.push({
      name: name as Name,
      ...(svc.name === name ? {} : { composeName: svc.name }),
      image: evaluated.image,
      ...(evaluated.entrypoint === undefined ? {} : { entrypoint: evaluated.entrypoint }),
      ...(evaluated.command === undefined ? {} : { command: evaluated.command }),
      ...(evaluated.workingDir === undefined ? {} : { workingDir: evaluated.workingDir }),
      ...(evaluated.user === undefined ? {} : { user: evaluated.user }),
      env,
      secretEnv,
      files: evaluated.vols.files,
      mounts: evaluated.vols.mounts,
      ports,
      aliases: [joinName(input.resourceKey, name) as Name],
      ...(evaluated.healthcheck === undefined ? {} : { healthcheck: evaluated.healthcheck }),
      dependsOn,
      memoryMaxMb,
      ...(cpus !== undefined && Number.isFinite(cpus) && cpus > 0 ? { cpus } : {}),
      oomPriority: isDatabaseImage(evaluated.image) ? "database" : "app",
      capAdd: [...(spec.cap_add ?? [])],
      readOnlyRootfs: spec.read_only === true,
      restart,
      excludeFromHealth: truthy(spec.exclude_from_hc) || restart === "no",
    });
  }

  // volumes_from copies the other service's mounts (after all are known).
  for (const [i, svc] of model.services.entries()) {
    for (const from of svc.spec.volumes_from ?? []) {
      const [source, mode] = from.split(":");
      const theirs = mountsByService.get(source!);
      if (theirs === undefined) continue;
      const c = containers[i]!;
      const mounts = [
        ...c.mounts,
        ...theirs.mounts
          .filter((m) => !c.mounts.some((own) => own.target === m.target))
          .map((m) => (mode === "ro" ? { ...m, readOnly: true } : m)),
      ];
      containers[i] = { ...c, mounts, files: [...c.files, ...theirs.files] };
    }
  }

  routes.sort((a, b) => (b.path ?? "").length - (a.path ?? "").length);

  const group = yield* decodeGroup({
    id: input.groupId,
    kind: "service",
    revision: input.revision,
    envNetwork: input.envNetwork,
    containers,
    volumes: [...volumes].map((name) => ({ name })),
  }).pipe(Effect.mapError((e) => fail(`invalid deploy spec: ${e.message}`, input.slug)));

  return { group, generated: resolver.generated, routes };
});
