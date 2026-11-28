/** Compose file decoding and the small parsers for its value formats. */
import { Effect, Schema } from "effect";
import { parse as parseYaml } from "yaml";
import { TemplateError } from "./error.ts";

const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]);
const opt = <S extends Schema.Top>(s: S) => Schema.optionalKey(Schema.NullOr(s));

const StringOrList = Schema.Union([Schema.String, Schema.Array(Scalar)]);

const LongVolume = Schema.Struct({
  type: opt(Schema.String),
  source: opt(Schema.String),
  target: opt(Schema.String),
  read_only: opt(Schema.Boolean),
  content: opt(Scalar),
  is_directory: opt(Schema.Boolean),
  isDirectory: opt(Schema.Boolean),
});
export type LongVolume = typeof LongVolume.Type;

const LongPort = Schema.Struct({
  target: opt(Scalar),
  published: opt(Scalar),
  protocol: opt(Schema.String),
});

const Healthcheck = Schema.Struct({
  test: opt(StringOrList),
  interval: opt(Scalar),
  timeout: opt(Scalar),
  retries: opt(Scalar),
  start_period: opt(Scalar),
  disable: opt(Schema.Boolean),
});
export type ComposeHealthcheck = typeof Healthcheck.Type;

const Limits = Schema.Struct({ memory: opt(Scalar), cpus: opt(Scalar) });

export const ComposeService = Schema.Struct({
  image: opt(Scalar),
  build: Schema.optionalKey(Schema.Unknown),
  command: opt(StringOrList),
  entrypoint: opt(StringOrList),
  working_dir: opt(Scalar),
  user: opt(Scalar),
  environment: opt(
    Schema.Union([
      Schema.Array(Schema.NullOr(Scalar)),
      Schema.Record(Schema.String, Schema.NullOr(Scalar)),
    ]),
  ),
  env_file: Schema.optionalKey(Schema.Unknown),
  volumes: opt(Schema.Array(Schema.Union([Schema.String, LongVolume]))),
  volumes_from: opt(Schema.Array(Schema.String)),
  ports: opt(Schema.Array(Schema.Union([Scalar, LongPort]))),
  expose: opt(Schema.Array(Scalar)),
  healthcheck: opt(Healthcheck),
  depends_on: opt(
    Schema.Union([
      Schema.Array(Schema.String),
      Schema.Record(Schema.String, Schema.NullOr(Schema.Struct({ condition: opt(Schema.String) }))),
    ]),
  ),
  restart: opt(Scalar),
  cap_add: opt(Schema.Array(Schema.String)),
  read_only: opt(Schema.Boolean),
  exclude_from_hc: opt(Scalar),
  network_mode: opt(Schema.String),
  pid: opt(Schema.String),
  ipc: opt(Schema.String),
  userns_mode: opt(Schema.String),
  privileged: opt(Schema.Boolean),
  devices: Schema.optionalKey(Schema.Unknown),
  configs: Schema.optionalKey(Schema.Unknown),
  secrets: Schema.optionalKey(Schema.Unknown),
  extends: Schema.optionalKey(Schema.Unknown),
  deploy: opt(Schema.Struct({ resources: opt(Schema.Struct({ limits: opt(Limits) })) })),
  mem_limit: opt(Scalar),
  cpus: opt(Scalar),
});
export type ComposeService = typeof ComposeService.Type;

const TopLevelVolume = Schema.Struct({
  driver_opts: opt(Schema.Record(Schema.String, Scalar)),
});

export const ComposeFile = Schema.Struct({
  services: Schema.Record(Schema.String, Schema.NullOr(ComposeService)),
  volumes: opt(Schema.Record(Schema.String, Schema.NullOr(TopLevelVolume))),
});
export type ComposeFile = typeof ComposeFile.Type;

const decodeCompose = Schema.decodeUnknownEffect(ComposeFile);

export const loadCompose = Effect.fnUntraced(function* (
  yaml: string,
  subject?: string,
): Effect.fn.Return<ComposeFile, TemplateError> {
  const fail = (message: string) =>
    new TemplateError(subject === undefined ? { message } : { message, subject });
  const raw = yield* Effect.try({
    try: (): unknown => parseYaml(yaml, { merge: true, maxAliasCount: 1000 }),
    catch: (e) => fail(`invalid YAML: ${e instanceof Error ? e.message : String(e)}`),
  });
  return yield* decodeCompose(raw).pipe(
    Effect.mapError((e) => fail(`invalid Compose file: ${e.message}`)),
  );
});

export const scalarString = (v: string | number | boolean): string => String(v);

/** Compose environment in either form. `null` values mean "take from the variables". */
export const environmentEntries = (
  env: ComposeService["environment"],
): ReadonlyArray<readonly [string, string | null]> => {
  if (env === undefined || env === null) return [];
  if (Array.isArray(env)) {
    const out: Array<readonly [string, string | null]> = [];
    for (const item of env as ReadonlyArray<string | number | boolean | null>) {
      if (item === null) continue;
      const s = String(item);
      const eq = s.indexOf("=");
      out.push(eq === -1 ? [s.trim(), null] : [s.slice(0, eq).trim(), s.slice(eq + 1)]);
    }
    return out;
  }
  return Object.entries(env as Record<string, string | number | boolean | null>).map(
    ([k, v]) => [k, v === null ? null : String(v)] as const,
  );
};

/** Compose duration (`1m30s`, `500ms`, `10`) in whole seconds, rounded up. */
export const parseDuration = (v: string | number | boolean): number | null => {
  if (typeof v === "number") return Math.ceil(v);
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.ceil(Number(s));
  const re = /(\d+(?:\.\d+)?)(ms|us|µs|ns|h|m|s)/gy;
  let total = 0;
  let consumed = 0;
  for (let m = re.exec(s); m !== null; m = re.exec(s)) {
    const n = Number(m[1]);
    const unit = { h: 3600, m: 60, s: 1, ms: 1e-3, us: 1e-6, µs: 1e-6, ns: 1e-9 }[m[2]!]!;
    total += n * unit;
    consumed = re.lastIndex;
  }
  if (consumed !== s.length || s.length === 0) return null;
  return Math.ceil(total - 1e-9);
};

/** Compose byte size (`512m`, `1.5G`, `1073741824`) in MiB, rounded up. */
export const parseMemoryMb = (v: string | number | boolean): number | null => {
  if (typeof v === "number") return Math.ceil(v / (1024 * 1024));
  const m = /^(\d+(?:\.\d+)?)\s*([bkmgt]?)i?b?$/i.exec(String(v).trim());
  if (!m) return null;
  const factor = { "": 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[
    m[2]!.toLowerCase()
  ]!;
  return Math.ceil((Number(m[1]) * factor) / 1024 ** 2);
};

/** Splits a command string like a POSIX shell would for simple cases (quotes, backslashes). */
export const shellSplit = (s: string): Array<string> => {
  const out: Array<string> = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1]!)) {
        const n = s[++i]!;
        if (n !== "\n") cur += n;
      } else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < s.length) {
      const n = s[++i]!;
      if (n !== "\n") cur += n;
      has = true;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
};

const SHELLS = /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|ash|dash|zsh)$/;

/** Command from Compose form. `sh -c` scripts written without quotes stay one argument. */
export const commandArgs = (v: string | ReadonlyArray<string>): Array<string> => {
  if (typeof v !== "string") return [...v];
  const args = shellSplit(v);
  if (args.length > 3 && SHELLS.test(args[0]!) && args[1] === "-c") {
    return [args[0]!, "-c", args.slice(2).join(" ")];
  }
  return args;
};

export interface PortSpec {
  readonly containerPorts: ReadonlyArray<number>;
  readonly published: boolean;
  readonly protocol: string;
}

const range = (s: string): Array<number> | null => {
  const m = /^(\d+)(?:-(\d+))?$/.exec(s.trim());
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] === undefined ? a : Number(m[2]);
  if (b < a || b - a > 1000) return null;
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
};

/** `[ip:][host:]container[/proto]` or the long form. Null when it can't be read. */
export const parsePort = (
  p: string | number | boolean | { target?: unknown; published?: unknown; protocol?: unknown },
): PortSpec | null => {
  if (typeof p === "object" && p !== null) {
    const target = range(String(p.target ?? ""));
    if (target === null) return null;
    return {
      containerPorts: target,
      published: true,
      protocol: typeof p.protocol === "string" ? p.protocol.toLowerCase() : "tcp",
    };
  }
  let s = String(p).trim();
  let protocol = "tcp";
  const slash = s.lastIndexOf("/");
  if (slash !== -1) {
    protocol = s.slice(slash + 1).toLowerCase();
    s = s.slice(0, slash);
  }
  const container = range(s.slice(s.lastIndexOf(":") + 1));
  if (container === null) return null;
  return { containerPorts: container, published: true, protocol };
};

const MODES = new Set([
  "ro",
  "rw",
  "z",
  "Z",
  "rslave",
  "rprivate",
  "rshared",
  "slave",
  "private",
  "shared",
  "cached",
  "delegated",
  "consistent",
  "nocopy",
]);

export interface ShortVolume {
  /** Undefined for an anonymous volume (`- /data`). */
  readonly source: string | undefined;
  readonly target: string;
  readonly readOnly: boolean;
}

/** Short volume syntax `source:target[:mode]`, after interpolation. */
export const parseShortVolume = (s: string): ShortVolume => {
  const parts = s.trim().split(":");
  let readOnly = false;
  if (parts.length >= 3 && parts[parts.length - 1]!.split(",").every((m) => MODES.has(m))) {
    readOnly = parts
      .pop()!
      .split(",")
      .some((m) => m === "ro");
  }
  if (parts.length === 1) return { source: undefined, target: parts[0]!, readOnly };
  return { source: parts[0]!, target: parts.slice(1).join(":"), readOnly };
};

export type VolumeSourceKind = "named" | "relative" | "absolute";

export const volumeSourceKind = (source: string): VolumeSourceKind => {
  if (source.startsWith("/") || source.startsWith("~") || /^[A-Za-z]:[\\/]/.test(source)) {
    return "absolute";
  }
  return source.startsWith(".") || source.includes("/") ? "relative" : "named";
};

/** Host files that templates mount for convenience. Dropped: the container keeps its own. */
export const DROPPED_HOST_PATHS = new Set([
  "/etc/localtime",
  "/etc/timezone",
  "/dev/urandom",
  "/dev/random",
  "/dev/null",
]);

export const isSocketPath = (p: string): boolean =>
  /\.sock$/.test(p) || /(^|\/)(docker|podman)\.sock/.test(p) || p === "/var/run/docker";
