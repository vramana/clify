/**
 * Coolify service templates and Compose files -> agent deploy specs.
 *
 * Pure: no I/O. The catalog JSON (docs/upstream/service-templates.json format) is fetched
 * by the TeamDO and passed in. This file fixes the public API.
 */
import type { Group, Name } from "@clify/protocol";
import { Effect } from "effect";
import { type AnalyzeOptions, loadModel } from "./analyze.ts";
import { parseCatalog as parseCatalogImpl, type TemplateEntry } from "./catalog.ts";
import { compile } from "./compile.ts";
import { TemplateError } from "./error.ts";

export { TemplateError };
export type { AnalyzeOptions, TemplateEntry };
export { restoreServiceUrls } from "./catalog.ts";
export { isDatabaseImage } from "./compile.ts";
export { interpolate, references, RequiredVariableError } from "./interpolate.ts";
export { parseMagic } from "./magic.ts";
export { commandArgs, parseDuration, parseMemoryMb, shellSplit } from "./compose.ts";

/**
 * Parses Coolify's service-templates.json (or service-templates-latest.json, or its JSON
 * text). Entries marked `ignore` are dropped. In the legacy file, where Coolify rewrote
 * SERVICE_URL to SERVICE_FQDN, `compose` gets SERVICE_URL back (see `restoreServiceUrls`).
 */
export const parseCatalog = (
  json: unknown,
): Effect.Effect<ReadonlyMap<string, TemplateEntry>, TemplateError> => parseCatalogImpl(json);

export interface ComposeAnalysis {
  readonly services: ReadonlyArray<{
    readonly name: string;
    readonly image: string;
    /** Container ports that need a public URL (from SERVICE_URL_/SERVICE_FQDN_ suffixes or `# port`). */
    readonly httpPorts: ReadonlyArray<number>;
  }>;
  /** Why this Compose file can't run under the locked policy (socket, host network, UDP, ...). Empty = supported. */
  readonly unsupported: ReadonlyArray<string>;
  /** What was dropped to fit the policy without stopping the deploy (optional sockets, extra TCP ports). */
  readonly warnings: ReadonlyArray<string>;
  /** Variables the file requires (`${X:?}`) with no default. Compiling fails until they are set. */
  readonly required: ReadonlyArray<string>;
}

export const analyzeCompose = (
  yaml: string,
  defaultPort?: number,
  options: AnalyzeOptions = {},
): Effect.Effect<ComposeAnalysis, TemplateError> =>
  loadModel(yaml, defaultPort, options).pipe(
    Effect.map((m) => ({
      services: m.services.map((s) => ({ name: s.name, image: s.image, httpPorts: s.httpPorts })),
      unsupported: m.unsupported,
      warnings: m.warnings,
      required: m.required,
    })),
  );

export interface CompileServiceInput {
  readonly groupId: Name;
  readonly resourceKey: Name;
  readonly envNetwork: Name;
  readonly revision: string;
  readonly compose: string;
  readonly defaultPort?: number;
  /** Catalog slug, when compiling a template (enables template-specific allowances). */
  readonly slug?: string;
  /** Magic values generated on earlier deploys (SERVICE_PASSWORD_X etc.), by variable name. */
  readonly stored: Readonly<Record<string, string>>;
  /**
   * Public URLs per Compose service (original Compose name), e.g.
   * { plausible: ["https://stats.acme.com"] }. The first one feeds SERVICE_URL_/SERVICE_FQDN_.
   * A port (`https://x.com:3000`) picks that HTTP port; a path becomes the route's path.
   */
  readonly domains: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * User variables from coolify.json, already resolved, per Compose service ("*" = all).
   * They are injected into the containers they target and win over Compose `${...}`
   * defaults and magic values of the same name.
   */
  readonly env: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly secretEnv: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly memory: {
    readonly defaultMb: number;
    readonly perService: Readonly<Record<string, number>>;
  };
  /** Host port per (Compose service, container port), from ServerDO.allocatePorts. */
  readonly hostPort: (service: string, containerPort: number) => number;
  /**
   * Random source for new magic values. Must return exactly `length` characters:
   * - "password": letters and digits (SERVICE_PASSWORD_*, Laravel Str::password without symbols)
   * - "base64": letters and digits (Coolify's SERVICE_BASE64_* is Str::random, not base64)
   * - "hex": lowercase hex digits (also the byte source for SERVICE_REALBASE64_*)
   * - "user": letters and digits (SERVICE_USER_*)
   */
  readonly generate: (kind: "password" | "base64" | "hex" | "user", length: number) => string;
}

export interface CompiledService {
  readonly group: Group;
  /** New magic values to persist and pass back as `stored` next time. */
  readonly generated: Readonly<Record<string, string>>;
  /** Public routes for the Cloudflare Tunnel ingress, longest path first. */
  readonly routes: ReadonlyArray<{
    readonly hostname: string;
    /** Original Compose service name. */
    readonly service: string;
    readonly containerPort: number;
    readonly hostPort: number;
    /** Path prefix for path-routed templates (Appwrite's `/v1`). Absent = the whole host. */
    readonly path?: string;
  }>;
}

export const compileService = (
  input: CompileServiceInput,
): Effect.Effect<CompiledService, TemplateError> => compile(input);
