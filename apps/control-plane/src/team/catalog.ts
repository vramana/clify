/**
 * Coolify service template catalog, cached in SQLite one row per template and refreshed on
 * use when older than 24 hours. A failed refresh keeps the cached copy.
 */
import type { TemplateEntry } from "@clify/templates";
import { Effect } from "effect";
import { KV, jsonOr } from "./common.ts";
import { Runtime, TeamContext, TemplatesLib, teamError } from "./services.ts";

/** What Coolify itself pulls (config/constants.php `services.official`). */
export const CATALOG_URL = "https://cdn.coollabs.io/coolify/service-templates-latest.json";
export const CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;

const refresh = Effect.gen(function* () {
  const { store } = yield* TeamContext;
  const runtime = yield* Runtime;
  const templates = yield* TemplatesLib;
  const json = yield* Effect.tryPromise({
    try: async () => {
      const response = await runtime.fetch(CATALOG_URL, {
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.json()) as unknown;
    },
    catch: (e) => teamError(`could not download the service template catalog: ${String(e)}`),
  });
  const catalog = yield* templates
    .parseCatalog(json)
    .pipe(Effect.mapError((e) => teamError(`invalid service template catalog: ${e.message}`)));
  store.transaction(() => {
    store.replaceTemplates([...catalog].map(([slug, entry]) => [slug, JSON.stringify(entry)]));
    store.set(KV.templatesFetchedAt, String(runtime.now()));
  });
});

export const templateEntry = (slug: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const fetchedAt = Number(store.get(KV.templatesFetchedAt) ?? "0");
    const failedAt = Number(store.get(KV.templatesFailedAt) ?? "0");
    const hasCache = store.get(KV.templatesFetchedAt) !== undefined;
    const stale = runtime.now() - fetchedAt > CATALOG_MAX_AGE_MS;
    // With a cached copy, wait a while before retrying a failed refresh.
    if (stale && !(hasCache && runtime.now() - failedAt < RETRY_AFTER_FAILURE_MS)) {
      const refreshed = yield* Effect.result(refresh);
      if (refreshed._tag === "Failure") {
        store.set(KV.templatesFailedAt, String(runtime.now()));
        if (!hasCache) return yield* refreshed.failure;
      }
    }
    const entry = jsonOr<TemplateEntry | null>(store.template(slug), null);
    if (!entry) return yield* teamError(`unknown service template "${slug}"`);
    return entry;
  });
