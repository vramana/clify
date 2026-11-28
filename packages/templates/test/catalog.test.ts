import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { analyzeCompose, compileService, parseCatalog } from "../src/index.ts";
import { assertValidGroup, catalog, input, name } from "./helpers.ts";

const analyses = () =>
  [...catalog()].map(([slug, entry]) => ({
    slug,
    entry,
    analysis: Effect.runSync(analyzeCompose(entry.compose, entry.port, { slug })),
  }));

describe("catalog", () => {
  test("parses every entry and decodes the compose", () => {
    const c = catalog();
    expect(c.size).toBeGreaterThan(300);
    const ghost = c.get("ghost")!;
    expect(ghost.port).toBe(2368);
    expect(ghost.compose).toContain("services:");
    expect(ghost.tags.length).toBeGreaterThan(0);
  });

  test("drops ignored entries and accepts JSON text", () => {
    const b64 = (s: string) => btoa(s);
    const parsed = Effect.runSync(
      parseCatalog(
        JSON.stringify({
          kept: { compose: b64("services:\n  a:\n    image: a\n"), tags: null, port: "80" },
          flagged: { compose: b64("services: {}\n"), ignore: true },
          raw: { compose: b64("# ignore: true\nservices: {}\n") },
        }),
      ),
    );
    expect([...parsed.keys()]).toEqual(["kept"]);
    expect(parsed.get("kept")).toEqual({
      slug: "kept",
      compose: "services:\n  a:\n    image: a\n",
      tags: [],
      port: 80,
    });
  });

  test("restores SERVICE_URL in the legacy SERVICE_FQDN catalog", () => {
    const n8n = catalog().get("n8n")!.compose;
    expect(n8n).toContain("SERVICE_URL_N8N_5678");
    expect(n8n).toContain("WEBHOOK_URL=${SERVICE_URL_N8N}");
    const forgejo = catalog().get("forgejo")!.compose;
    expect(forgejo).toContain("FORGEJO__server__DOMAIN=${SERVICE_FQDN_FORGEJO}");
  });

  test("analyzes every template without failing", () => {
    const all = analyses();
    const supported = all.filter((a) => a.analysis.unsupported.length === 0);
    // 319 of 359 at the time of writing; the rest need sockets, host paths, UDP, ...
    expect(supported.length).toBeGreaterThanOrEqual(300);
    expect(supported.length).toBeLessThan(all.length);
    for (const slug of ["authentik", "supabase", "ghost", "n8n", "uptime-kuma", "appwrite"]) {
      expect({ slug, ok: supported.some((a) => a.slug === slug) }).toEqual({
        slug,
        ok: slug !== "appwrite",
      });
    }
    for (const slug of ["portainer", "pi-hole", "jitsi", "minecraft"]) {
      expect(all.find((a) => a.slug === slug)!.analysis.unsupported.length).toBeGreaterThan(0);
    }
  });

  test("compiles every supported template into a valid Group", async () => {
    const supported = analyses().filter((a) => a.analysis.unsupported.length === 0);
    const failures: Array<string> = [];
    for (const { slug, entry, analysis } of supported) {
      const domains = Object.fromEntries(
        analysis.services
          .filter((s) => s.httpPorts.length > 0)
          .map((s) => [s.name, [`https://${s.name.replace(/[^a-z0-9-]/gi, "-")}.example.com`]]),
      );
      const result = await Effect.runPromise(
        Effect.result(
          compileService(
            input(entry.compose, {
              groupId: name("g-01"),
              slug,
              domains,
              env: { "*": Object.fromEntries(analysis.required.map((v) => [v, "set-by-user"])) },
              ...(entry.port === undefined ? {} : { defaultPort: entry.port }),
            }),
          ),
        ),
      );
      if (result._tag === "Failure") {
        failures.push(`${slug}: ${result.failure.message}`);
        continue;
      }
      const { group, routes } = result.success;
      assertValidGroup(group);
      expect(group.containers.length).toBe(analysis.services.length);
      expect(routes.length).toBe(Object.keys(domains).length);
    }
    expect(failures).toEqual([]);
  });
});
