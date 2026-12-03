/** Cached service template catalog, one row per template. */
import type { TemplateEntry } from "@clify/templates";
import type { Storage } from "../../lib/sql.ts";
import { atomic, json, rows, run } from "./schema.ts";
import type { Settings } from "./settings.ts";

export interface TemplateCache {
  /** Undefined when the slug is not in the cached catalog. */
  entry(slug: string): TemplateEntry | undefined;
  /** Replaces the whole catalog and records the refresh time in the settings. */
  replace(entries: ReadonlyMap<string, TemplateEntry>): void;
}

export const makeTemplateCache = (
  storage: Storage,
  settings: Settings,
  now: () => number,
): TemplateCache => ({
  entry: (slug) =>
    json<TemplateEntry | null>(
      rows(storage, "SELECT entry FROM templates WHERE slug = ?", slug)[0]?.entry,
      null,
    ) ?? undefined,

  replace: (entries) =>
    atomic(storage, () => {
      run(storage, "DELETE FROM templates");
      for (const [slug, entry] of entries) {
        run(
          storage,
          "INSERT INTO templates (slug, entry) VALUES (?, ?)",
          slug,
          JSON.stringify(entry),
        );
      }
      settings.update({ templatesFetchedAt: now() });
    }),
});
