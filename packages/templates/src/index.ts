/**
 * Coolify service templates and Compose files -> agent deploy specs.
 *
 * Pure: no I/O. The catalog JSON (docs/upstream/service-templates.json format) is fetched
 * by the TeamDO and passed in. This file fixes the public API.
 */
import type { Group, Name } from "@clify/protocol";
import { Effect, Schema } from "effect";

export class TemplateError extends Schema.TaggedError<TemplateError>()("TemplateError", {
  message: Schema.String,
  /** Compose service or template slug the error is about, when known. */
  subject: Schema.optionalKey(Schema.String),
}) {}

export interface TemplateEntry {
  readonly slug: string;
  /** Compose YAML (decoded from the catalog's base64). */
  readonly compose: string;
  /** `# port:` header: main HTTP port. */
  readonly port?: number;
  readonly documentation?: string;
  readonly slogan?: string;
  readonly category?: string;
  readonly tags: ReadonlyArray<string>;
  readonly logo?: string;
}

/** Parses Coolify's service-templates.json. Entries marked `ignore` are dropped. */
export const parseCatalog = (
  _json: unknown,
): Effect.Effect<ReadonlyMap<string, TemplateEntry>, TemplateError> =>
  Effect.fail(new TemplateError({ message: "not implemented" }));

export interface ComposeAnalysis {
  readonly services: ReadonlyArray<{
    readonly name: string;
    readonly image: string;
    /** Container ports that need a public URL (from SERVICE_URL_/SERVICE_FQDN_ suffixes or `# port`). */
    readonly httpPorts: ReadonlyArray<number>;
  }>;
  /** Why this Compose file can't run under the locked policy (socket, host network, UDP, ...). Empty = supported. */
  readonly unsupported: ReadonlyArray<string>;
}

export const analyzeCompose = (
  _yaml: string,
  _defaultPort?: number,
): Effect.Effect<ComposeAnalysis, TemplateError> =>
  Effect.fail(new TemplateError({ message: "not implemented" }));

export interface CompileServiceInput {
  readonly groupId: Name;
  readonly resourceKey: Name;
  readonly envNetwork: Name;
  readonly revision: string;
  readonly compose: string;
  readonly defaultPort?: number;
  /** Magic values generated on earlier deploys (SERVICE_PASSWORD_X etc.), by variable name. */
  readonly stored: Readonly<Record<string, string>>;
  /** Public URLs per Compose service, e.g. { plausible: ["https://stats.acme.com"] }. */
  readonly domains: Readonly<Record<string, ReadonlyArray<string>>>;
  /** User variables from coolify.json, already resolved, per Compose service ("*" = all). */
  readonly env: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly secretEnv: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly memory: {
    readonly defaultMb: number;
    readonly perService: Readonly<Record<string, number>>;
  };
  /** Host port per (Compose service, container port), from ServerDO.allocatePorts. */
  readonly hostPort: (service: string, containerPort: number) => number;
  /** Random source for new magic values. */
  readonly generate: (kind: "password" | "base64" | "hex" | "user", length: number) => string;
}

export interface CompiledService {
  readonly group: Group;
  /** New magic values to persist and pass back as `stored` next time. */
  readonly generated: Readonly<Record<string, string>>;
  /** Public routes for the Cloudflare Tunnel ingress. */
  readonly routes: ReadonlyArray<{
    readonly hostname: string;
    readonly service: string;
    readonly containerPort: number;
    readonly hostPort: number;
  }>;
}

export const compileService = (
  _input: CompileServiceInput,
): Effect.Effect<CompiledService, TemplateError> =>
  Effect.fail(new TemplateError({ message: "not implemented" }));
