/** End to end through the real @clify/config package (no config fake). */
import { describe, expect, test } from "bun:test";
import { secretBox } from "../src/lib/crypto.ts";
import { runner } from "../src/team/layer.ts";
import { onPush } from "../src/team/plan.ts";
import * as settings from "../src/team/settings.ts";
import * as team from "../src/team/team.ts";
import { MASTER_KEY, fakeTemplates, makeHarness, report } from "./team-harness.ts";

const file = (memory: string) =>
  JSON.stringify({
    version: 1,
    resources: {
      api: {
        type: "application",
        build: { pack: "dockerfile" },
        ports: { exposes: "3000" },
        domains: ["https://api.acme.com"],
        limits: { memory: memory },
        env: {
          SESSION_SECRET: { generate: "password", length: 32 },
          DATABASE_URL: { ref: "resource.db.internal_url" },
        },
      },
      db: { type: "postgresql", limits: { memory: "512m" } },
    },
  });

describe("TeamDO with the real config package", () => {
  test("push, apply, and a no-op second push only rebuilds", async () => {
    const base = await makeHarness();
    // Same fakes, real config.
    const run = runner({
      context: { db: base.db, box: await secretBox(MASTER_KEY), setAlarm: async () => {} },
      runtime: {
        now: () => base.clock.now,
        randomId: (p) => `${p}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
        random: (kind, length) => `${kind}${length}value`,
        sleep: async () => {},
        publicUrl: "https://clify.test",
        releasesUrl: "https://releases.test",
        fetch: async () => new Response("ok"),
      },
      directory: base.directory,
      server: base.server,
      github: base.github,
      cloudflare: base.cloudflare,
      templates: fakeTemplates,
    });
    await run(team.init({ teamId: "t_1", name: "Acme" }));
    await run(
      settings.setCloudflare({ apiToken: "tok", accountId: "0123456789abcdef0123456789abcdef" }),
    );
    base.db.servers.add({ id: "srv_a", name: "web-1", tunnelId: "tun-a", createdAt: 0 });
    base.db.links.add({
      id: "lnk_cccccccc000000000000",
      repository: "acme/api",
      installationId: 7,
      path: "coolify.json",
      defaultServerId: "srv_a",
      createdAt: 0,
    });
    const pushAt = async (sha: string, text: string) => {
      base.github.putFile("acme/api", sha, "coolify.json", text);
      await run(
        onPush({
          installationId: 7,
          repository: "acme/api",
          branch: "main",
          after: sha,
          before: "0",
          deleted: false,
        }),
      );
    };

    await pushAt("1".repeat(40), file("256m"));
    const rev = base.db.revisions.list(1)[0]!;
    expect(rev.error).toBeUndefined();
    expect(rev.status).toBe("applying");
    const queue = base.server("srv_a").queue;
    expect(queue.map((q) => q.command._tag)).toEqual(["deploy", "build"]);
    const dbDeploy = queue.shift()!;
    await run(team.onCommandFinished("srv_a", report(dbDeploy, true)));
    const build = queue.shift()!;
    await run(team.onCommandFinished("srv_a", report(build, true)));
    const appDeploy = queue.shift()!;
    if (appDeploy.command._tag !== "deploy") throw new Error("expected deploy");
    const container = appDeploy.command.group.containers[0];
    expect(container.image).toBe("localhost/clify/api-production:1111111");
    expect(container.secretEnv.DATABASE_URL).toContain("password32value");
    expect(container.memoryMaxMb).toBe(256);
    await run(team.onCommandFinished("srv_a", report(appDeploy, true)));
    expect(base.db.revisions.list(1)[0]!.status).toBe("applied");

    await pushAt("2".repeat(40), file("256m"));
    const second = base.db.revisions.list(1)[0]!;
    expect(second.changes).toEqual([]);
    expect(second.rebuild).toEqual(["api"]);

    await pushAt("3".repeat(40), file("512m"));
    const third = base.db.revisions.list(1)[0]!;
    expect(third.changes.map((c) => [c.resourceKey, c.action])).toEqual([["api", "update"]]);
  });
});
