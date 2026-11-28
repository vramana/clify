/** Coolify's published service-templates catalog. */
import { Effect, Schema } from "effect";
import { TemplateError } from "./error.ts";

export interface TemplateEntry {
  readonly slug: string;
  readonly compose: string;
  readonly port?: number;
  readonly documentation?: string;
  readonly slogan?: string;
  readonly category?: string;
  readonly tags: ReadonlyArray<string>;
  readonly logo?: string;
}

const optString = Schema.optionalKey(Schema.NullOr(Schema.String));
const Flag = Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Boolean, Schema.String])));

const CatalogEntry = Schema.Struct({
  compose: Schema.String,
  port: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  documentation: optString,
  slogan: optString,
  category: optString,
  logo: optString,
  tags: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  ignore: Flag,
});

const Catalog = Schema.Record(Schema.String, CatalogEntry);
const decodeCatalog = Schema.decodeUnknownEffect(Catalog);

const decodeBase64Utf8 = (b64: string): string => {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
};

const HOST_KEY = /DOMAIN|HOSTNAME|ALLOWED_HOSTS|SERVER_NAME/i;
const DECLARATION = /^(\s*-\s*['"]?|\s*['"]?)SERVICE_FQDN_(?=[A-Za-z0-9_]*['"]?\s*(?:=|:|$))/;

/**
 * Coolify publishes `service-templates.json` with every `SERVICE_URL` rewritten to
 * `SERVICE_FQDN` for old instances, where SERVICE_FQDN carried a scheme. Today SERVICE_FQDN
 * is the bare host, so a rewritten template would get `BASE_URL=stats.acme.com`. This puts
 * `SERVICE_URL` back where the original most likely had it: declarations, other identifiers
 * the rewrite hit (`X_SERVICE_URL`), and references that are not part of a host
 * (`https://${X}`, `sub.$X`) or a *DOMAIN/*HOSTNAME key. Checked against
 * service-templates-latest.json, about 20 of 360 templates keep a line that differs, mostly
 * where the originals themselves disagree (`N8N_HOST` is a URL in one n8n template, a host in
 * another). Prefer the latest file; it passes through unchanged.
 */
export const restoreServiceUrls = (compose: string): string => {
  if (compose.includes("SERVICE_URL_") || !compose.includes("SERVICE_FQDN_")) return compose;
  return compose
    .split("\n")
    .map((raw) => {
      if (!raw.includes("SERVICE_FQDN_")) return raw;
      const line = raw
        .replace(DECLARATION, "$1SERVICE_URL_")
        .replace(/(?<=[A-Za-z0-9])_SERVICE_FQDN(?=\b|_)/g, "_SERVICE_URL");
      const key = /^\s*(?:-\s*)?['"]?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]/.exec(line)?.[1] ?? "";
      if (HOST_KEY.test(key)) return line;
      return line.replace(/(\$\{?)SERVICE_FQDN_/g, (match, dollar: string, offset: number) =>
        /(:\/\/|[.@])$/.test(line.slice(0, offset)) ? match : `${dollar}SERVICE_URL_`,
      );
    })
    .join("\n");
};

export const parseCatalog = Effect.fnUntraced(function* (
  json: unknown,
): Effect.fn.Return<ReadonlyMap<string, TemplateEntry>, TemplateError> {
  const input = typeof json === "string" ? yield* parseJson(json) : json;
  const catalog = yield* decodeCatalog(input).pipe(
    Effect.mapError((e) => new TemplateError({ message: `invalid catalog: ${e.message}` })),
  );
  const out = new Map<string, TemplateEntry>();
  for (const [slug, entry] of Object.entries(catalog)) {
    if (entry.ignore === true || entry.ignore === "true") continue;
    const compose = yield* Effect.try({
      try: () => decodeBase64Utf8(entry.compose),
      catch: () => new TemplateError({ message: "compose is not valid base64", subject: slug }),
    });
    // Raw templates carry `# ignore: true`; the published catalog already leaves them out.
    if (/^#\s*ignore:\s*true\s*$/im.test(compose)) continue;
    const port = entry.port == null ? undefined : Number(entry.port);
    out.set(slug, {
      slug,
      compose: restoreServiceUrls(compose),
      tags: entry.tags ?? [],
      ...(port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535
        ? { port }
        : {}),
      ...(entry.documentation == null ? {} : { documentation: entry.documentation }),
      ...(entry.slogan == null ? {} : { slogan: entry.slogan }),
      ...(entry.category == null ? {} : { category: entry.category }),
      ...(entry.logo == null ? {} : { logo: entry.logo }),
    });
  }
  return out;
});

const parseJson = (s: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(s),
    catch: () => new TemplateError({ message: "catalog is not valid JSON" }),
  });
