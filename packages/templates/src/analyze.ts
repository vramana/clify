/**
 * Policy analysis of a Compose file: which services need public URLs on which ports, and
 * what the locked server policy forbids (decisions 13-17).
 */
import { Effect } from "effect";
import {
  type ComposeFile,
  type ComposeService,
  DROPPED_HOST_PATHS,
  environmentEntries,
  isSocketPath,
  loadCompose,
  parsePort,
  parseShortVolume,
  scalarString,
  volumeSourceKind,
} from "./compose.ts";
import type { TemplateError } from "./error.ts";
import {
  interpolate,
  type Lookup,
  RequiredVariableError,
  references,
  requiredVariables,
} from "./interpolate.ts";
import { parseMagic, serviceForIdentifier } from "./magic.ts";

/** Templates whose socket mount is optional: it is dropped instead of failing the analysis. */
const OPTIONAL_SOCKET_TEMPLATES = new Set(["authentik", "supabase"]);

const FORBIDDEN_CAPS = new Set([
  "ALL",
  "NET_ADMIN",
  "SYS_ADMIN",
  "SYS_MODULE",
  "SYS_TIME",
  "SYS_RESOURCE",
  "SYS_PTRACE",
  "NET_RAW",
]);

export interface AnalyzeOptions {
  /** Catalog slug, for template-specific allowances (optional socket mounts). */
  readonly slug?: string;
}

/** A `SERVICE_URL_*`/`SERVICE_FQDN_*` key written in a service's environment. */
export interface UrlDeclaration {
  readonly service: string;
  readonly identifier: string;
  readonly port?: number;
  /** Path from a value like `SERVICE_URL_API=/api`. */
  readonly path?: string;
}

export interface ServiceModel {
  readonly name: string;
  readonly spec: ComposeService;
  readonly image: string;
  readonly httpPorts: ReadonlyArray<number>;
  /** Path the declaration for this port asked for, if any. */
  readonly paths: ReadonlyMap<number, string>;
}

export interface ComposeModel {
  readonly compose: ComposeFile;
  readonly services: ReadonlyArray<ServiceModel>;
  /** Owner of each URL variable identifier (last declaration wins, as in Coolify). */
  readonly urlOwners: ReadonlyMap<string, UrlDeclaration>;
  readonly unsupported: ReadonlyArray<string>;
  /** Things dropped to fit the policy that do not stop the deploy. */
  readonly warnings: ReadonlyArray<string>;
  /** Variables the file requires (`${X:?}`) that have no default: the user must set them. */
  readonly required: ReadonlyArray<string>;
}

const unset: Lookup = () => undefined;

/** Interpolation with every variable unset, for analysis before values exist. */
export const interpolateDefaults = (s: string): string => {
  try {
    return interpolate(s, unset);
  } catch (e) {
    if (e instanceof RequiredVariableError) return s;
    throw e;
  }
};

const firstComposePort = (spec: ComposeService): number | undefined => {
  for (const p of [...(spec.expose ?? []), ...(spec.ports ?? [])]) {
    const parsed = parsePort(typeof p === "object" ? p : interpolateDefaults(scalarString(p)));
    if (parsed && parsed.protocol === "tcp" && parsed.containerPorts.length > 0) {
      return parsed.containerPorts[0];
    }
  }
  return undefined;
};

const declarationsOf = (
  service: string,
  spec: ComposeService,
): Array<UrlDeclaration & { key: string; value: string | null }> => {
  const out: Array<UrlDeclaration & { key: string; value: string | null }> = [];
  for (const [key, value] of environmentEntries(spec.environment)) {
    const magic = parseMagic(key);
    if (magic === null || (magic.kind !== "url" && magic.kind !== "fqdn")) continue;
    const path = value !== null && value.startsWith("/") && value !== "/" ? value : undefined;
    out.push({
      service,
      identifier: magic.identifier,
      key,
      value,
      ...(magic.port !== undefined ? { port: magic.port } : {}),
      ...(path !== undefined ? { path } : {}),
    });
  }
  return out;
};

const twin = (key: string) =>
  key.startsWith("SERVICE_URL_")
    ? `SERVICE_FQDN_${key.slice("SERVICE_URL_".length)}`
    : `SERVICE_URL_${key.slice("SERVICE_FQDN_".length)}`;

export const buildModel = (
  compose: ComposeFile,
  defaultPort: number | undefined,
  options: AnalyzeOptions,
): ComposeModel => {
  const unsupported: Array<string> = [];
  const warnings: Array<string> = [];
  const entries = Object.entries(compose.services).map(
    ([name, spec]) => [name, spec ?? {}] as const,
  );
  const names = entries.map(([n]) => n);
  if (entries.length === 0) unsupported.push("the Compose file has no services");

  const allDeclarations = new Map(entries.map(([n, s]) => [n, declarationsOf(n, s)]));
  const urlOwners = new Map<string, UrlDeclaration>();
  const services: Array<ServiceModel> = [];
  const socketOptional = options.slug !== undefined && OPTIONAL_SOCKET_TEMPLATES.has(options.slug);

  for (const [name, spec] of entries) {
    const why = (reason: string) => unsupported.push(`${name}: ${reason}`);

    // A service repeating another application's exact declaration only copies the value
    // (Coolify #11924); it does not get a URL of its own.
    const own = allDeclarations.get(name)!.filter((d) => {
      const owner = serviceForIdentifier(d.identifier, names);
      if (owner === undefined || owner === name) return true;
      const ownerDecls = allDeclarations.get(owner)!;
      return !ownerDecls.some(
        (o) => (o.key === d.key || o.key === twin(d.key)) && o.value === d.value,
      );
    });
    for (const d of own) {
      urlOwners.set(d.identifier, d);
      if (d.port !== undefined) urlOwners.set(`${d.identifier}_${d.port}`, d);
    }

    const httpPorts: Array<number> = [];
    const paths = new Map<number, string>();
    for (const d of own) {
      if (d.port !== undefined && !httpPorts.includes(d.port)) {
        httpPorts.push(d.port);
        if (d.path !== undefined) paths.set(d.port, d.path);
      }
    }
    const selfReferenced = environmentEntries(spec.environment).some(
      ([, v]) =>
        v !== null &&
        references(v).some((ref) => {
          const m = parseMagic(ref);
          return (
            m !== null &&
            (m.kind === "url" || m.kind === "fqdn") &&
            serviceForIdentifier(m.identifier, names) === name
          );
        }),
    );
    if (httpPorts.length === 0 && (own.length > 0 || selfReferenced)) {
      const port = firstComposePort(spec) ?? defaultPort;
      if (port !== undefined) {
        httpPorts.push(port);
        const path = own.find((d) => d.path !== undefined)?.path;
        if (path !== undefined) paths.set(port, path);
      } else if (own.length > 0) {
        why(`declares ${own[0]!.key} but no port; use SERVICE_URL_<NAME>_<PORT>`);
      }
    }

    const image = spec.image == null ? "" : interpolateDefaults(scalarString(spec.image));
    if (spec.build !== undefined && spec.build !== null) why("builds an image (build:)");
    else if (image === "") why("has no image");

    if (spec.network_mode === "host") why("uses the host network (network_mode: host)");
    else if (spec.network_mode != null && /^(service|container):/.test(spec.network_mode)) {
      why(`shares another container's network (network_mode: ${spec.network_mode})`);
    }
    if (spec.pid === "host") why("uses the host PID namespace (pid: host)");
    if (spec.ipc === "host") why("uses the host IPC namespace (ipc: host)");
    if (spec.userns_mode === "host") why("uses the host user namespace (userns_mode: host)");
    if (spec.privileged === true) why("runs privileged (privileged: true)");
    if (spec.devices != null && (!Array.isArray(spec.devices) || spec.devices.length > 0)) {
      why("maps host devices (devices:)");
    }
    for (const cap of spec.cap_add ?? []) {
      const c = cap.toUpperCase().replace(/^CAP_/, "");
      if (FORBIDDEN_CAPS.has(c)) why(`adds capability ${c}`);
    }
    if (spec.env_file != null) why("reads host env files (env_file:); set variables instead");
    if (spec.configs != null || spec.secrets != null) why("uses Compose configs or secrets");
    if (spec.extends != null) why("uses extends:");
    for (const from of spec.volumes_from ?? []) {
      const target = from.split(":")[0]!;
      if (from.startsWith("container:") || !names.includes(target)) {
        why(`takes volumes from ${from}, which is not a service of this file`);
      }
    }

    for (const v of spec.volumes ?? []) {
      let source: string | undefined;
      let type: string;
      if (typeof v === "string") {
        source = parseShortVolume(interpolateDefaults(v)).source;
        type = source === undefined || volumeSourceKind(source) === "named" ? "volume" : "bind";
      } else {
        source = v.source == null ? undefined : interpolateDefaults(v.source);
        type =
          v.type ??
          (source !== undefined && volumeSourceKind(source) !== "named" ? "bind" : "volume");
      }
      if (type === "tmpfs" || source === undefined) continue;
      if (type === "npipe") why(`mounts a named pipe (${source})`);
      if (type !== "bind") continue;
      if (isSocketPath(source)) {
        if (socketOptional) warnings.push(`${name}: dropped optional socket mount ${source}`);
        else why(`mounts a container socket (${source})`);
        continue;
      }
      if (volumeSourceKind(source) !== "absolute") continue;
      if (DROPPED_HOST_PATHS.has(source)) continue;
      why(`mounts a host path (${source})`);
    }

    const published: Array<number> = [];
    for (const p of spec.ports ?? []) {
      const parsed = parsePort(typeof p === "object" ? p : interpolateDefaults(scalarString(p)));
      if (parsed === null) {
        why(`has a port it cannot read (${JSON.stringify(p)})`);
      } else if (parsed.protocol !== "tcp") {
        why(`publishes a ${parsed.protocol.toUpperCase()} port (${parsed.containerPorts[0]})`);
      } else {
        published.push(...parsed.containerPorts.filter((c) => !httpPorts.includes(c)));
      }
    }
    if (published.length > 0) {
      if (httpPorts.length === 0) {
        why(`needs published TCP port ${published.join(", ")} without an HTTP URL`);
      } else {
        warnings.push(`${name}: dropped published TCP port ${published.join(", ")}`);
      }
    }

    services.push({ name, spec, image, httpPorts, paths });
  }

  for (const [key, vol] of Object.entries(compose.volumes ?? {})) {
    const device = vol?.driver_opts?.["device"];
    if (device !== undefined) unsupported.push(`volume ${key}: binds host path ${String(device)}`);
  }

  return { compose, services, urlOwners, unsupported, warnings, required: [] };
};

export const loadModel = Effect.fnUntraced(function* (
  yaml: string,
  defaultPort: number | undefined,
  options: AnalyzeOptions,
): Effect.fn.Return<ComposeModel, TemplateError> {
  const compose = yield* loadCompose(yaml, options.slug);
  return { ...buildModel(compose, defaultPort, options), required: requiredVariables(yaml) };
});
