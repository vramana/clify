/** TeamDO storage modules, through their interfaces, on bun:sqlite. */
import { describe, expect, test } from "bun:test";
import type { Resource } from "@clify/config";
import type { CommandReport } from "../src/contracts.ts";
import { type AppliedRecord, type TeamDb, openTeamDb } from "../src/team/db/index.ts";
import type { RevisionDraft } from "../src/team/db/revisions.ts";
import { app, postgres } from "./team-harness.ts";
import { memoryStorage } from "./sqlite.ts";

const LINK = "lnk_aaaaaaaa000000000000";

const open = () => {
  const clock = { now: Date.UTC(2026, 10, 28, 12, 0, 0) };
  let ids = 0;
  const storage = memoryStorage();
  const db: TeamDb = openTeamDb(storage, {
    now: () => clock.now,
    randomId: (prefix) => `${prefix}_${++ids}`,
  });
  db.links.add({
    id: LINK,
    repository: "acme/api",
    installationId: 7,
    path: "coolify.json",
    defaultServerId: "srv_a",
    createdAt: 0,
  });
  return { db, storage, clock };
};

const draft = (
  resources: Record<string, Resource>,
  extra: Partial<RevisionDraft> = {},
  environment = "production",
): RevisionDraft => ({
  linkId: LINK,
  repository: "acme/api",
  branch: "main",
  commitSha: "a".repeat(40),
  changes: Object.keys(resources).map((resourceKey) => ({
    resourceKey,
    action: "create" as const,
    destructive: false,
    fields: [],
  })),
  destructive: false,
  resolved: { name: environment, branch: "main", resources, moved: [] },
  rebuild: [],
  missing: [],
  ...extra,
});

const record = (revisionId: string, resource: Resource): AppliedRecord => ({
  linkId: LINK,
  environment: "production",
  resource: { key: resource.key, type: resource.type, fingerprint: "f", spec: resource },
  serverId: "srv_a",
  groupId: `${resource.key}-production`,
  branch: "main",
  revisionId,
});

const report = (
  commandId: string,
  tag: CommandReport["tag"],
  ok: boolean,
  extra: Partial<CommandReport> = {},
): CommandReport => ({
  commandId,
  tag,
  ok,
  ...(ok ? {} : { error: { code: "failed" as const, message: "exit 1" } }),
  tail: [],
  data: { _tag: "none" },
  startedAt: 0,
  finishedAt: 5,
  ...extra,
});

const op = (id: string, resourceKey: string, tag: string, next: string | null = null) => ({
  id,
  resourceKey,
  serverId: "srv_a",
  tag,
  groupId: `${resourceKey}-production`,
  next,
  commitSha: "a".repeat(40),
});

const noStage = {
  generated: [],
  connections: [],
  domains: { drop: [], put: [] },
  deploy: [],
  remove: [],
  forget: [],
  ops: [],
};

describe("revisions", () => {
  test("open picks the initial status and supersedes older waiting revisions", () => {
    const { db } = open();
    const first = db.revisions.open(draft({ api: app("api") }));
    expect(first.status).toBe("planning");
    const held = db.revisions.open(draft({ api: app("api") }, { missing: ["api.KEY"] }));
    expect(held.status).toBe("awaiting_approval");
    expect(held.error).toContain("api.KEY");
    expect(db.revisions.get(first.id)!.status).toBe("superseded");

    const staging = db.revisions.open(draft({ api: app("api") }, {}, "staging"));
    const destructive = db.revisions.open(draft({}, { destructive: true }));
    expect(destructive.status).toBe("awaiting_approval");
    expect(destructive.error).toBeUndefined();
    expect(db.revisions.get(held.id)!.status).toBe("superseded");
    // Other environments are left alone.
    expect(db.revisions.get(staging.id)!.status).toBe("planning");
    expect(db.revisions.list(10).map((r) => r.seq)).toEqual([4, 3, 2, 1]);
  });

  test("a failed config revision supersedes nothing", () => {
    const { db } = open();
    const held = db.revisions.open(draft({}, { destructive: true }));
    const failed = db.revisions.openFailed(
      { linkId: LINK, repository: "acme/api", branch: "main", commitSha: "b".repeat(40) },
      "coolify.json: invalid JSON",
    );
    expect(failed).toMatchObject({ status: "failed", environment: "main" });
    expect(db.revisions.get(held.id)!.status).toBe("awaiting_approval");
  });

  test("invalid transitions are refused and change nothing", () => {
    const { db } = open();
    const rev = db.revisions.open(draft({ api: app("api") }));
    expect(() => db.revisions.transition(rev.id, { _tag: "reject", by: "u_1" })).toThrow(
      "revision is planning, not awaiting approval",
    );
    expect(() => db.revisions.transition(rev.id, { _tag: "complete" })).toThrow("not applying");
    expect(() => db.revisions.transition("rev_nope", { _tag: "apply" })).toThrow(
      "unknown revision",
    );
    db.revisions.transition(rev.id, { _tag: "apply" });
    expect(() => db.revisions.transition(rev.id, { _tag: "apply" })).toThrow(
      "revision is applying, not planning or awaiting approval",
    );
    db.revisions.transition(rev.id, { _tag: "fail", error: "boom" });
    expect(() => db.revisions.transition(rev.id, { _tag: "fail", error: "again" })).toThrow();
    expect(db.revisions.get(rev.id)).toMatchObject({ status: "failed", error: "boom" });
  });

  test("destructive changes need an approval; missing variables block both", () => {
    const { db } = open();
    const rev = db.revisions.open(draft({}, { destructive: true, missing: ["db.KEY"] }));
    const approval = { _tag: "approve", by: "u_1", deleteData: true } as const;
    expect(() => db.revisions.transition(rev.id, approval)).toThrow("Missing required variables");
    const held = db.revisions.transition(rev.id, { _tag: "hold", missing: [] });
    expect(held).toMatchObject({ status: "awaiting_approval", missing: [] });
    expect(held.error).toBeUndefined();
    expect(() => db.revisions.transition(rev.id, { _tag: "apply" })).toThrow("needs an approval");
    const applying = db.revisions.transition(rev.id, approval);
    expect(applying).toMatchObject({ status: "applying", deleteData: true });
  });
});

describe("apply journal", () => {
  const applying = (db: TeamDb, resources: Record<string, Resource>) => {
    const rev = db.revisions.open(draft(resources));
    return db.revisions.transition(rev.id, { _tag: "apply" });
  };

  test("a build chains its deploy; the record is applied when the deploy succeeds", () => {
    const { db } = open();
    const rev = applying(db, { api: app("api"), db: postgres("db") });
    db.journal.stage(rev, {
      ...noStage,
      generated: [{ resourceKey: "db", name: "__password", sealed: "sealed-pw" }],
      deploy: [record(rev.id, postgres("db")), record(rev.id, app("api"))],
      ops: [op("op_db", "db", "deploy"), op("op_build", "api", "build", "sealed-deploy")],
    });
    expect(db.journal.isPending("op_db")).toBe(true);
    db.journal.enqueued("op_db", "c1");
    db.journal.enqueued("op_build", "c2");
    expect(db.journal.isPending("op_db")).toBe(false);
    expect(
      db.journal.generated({ linkId: LINK, environment: "production", resourceKey: "db" }),
    ).toEqual({ __password: "sealed-pw" });

    expect(db.journal.record("srv_a", report("c1", "deploy", true))).toMatchObject({
      _tag: "succeeded",
    });
    expect(db.journal.settle(rev.id)).toEqual({ done: false, backupsChanged: true });
    expect(db.journal.applied().map((r) => r.resource.key)).toEqual(["db"]);

    const chained = db.journal.record("srv_a", report("c2", "build", true));
    if (chained._tag !== "chained") throw new Error(chained._tag);
    expect(chained.sealedBy).toBe("op_build");
    expect(chained.op).toMatchObject({ tag: "deploy", next: "sealed-deploy", resourceKey: "api" });
    expect(db.journal.settle(rev.id)).toEqual({ done: false, backupsChanged: false });

    db.journal.enqueued(chained.op.id, "c3");
    db.journal.record("srv_a", report("c3", "deploy", true, { finishedAt: 9 }));
    expect(db.journal.settle(rev.id)).toEqual({ done: true, backupsChanged: true });
    expect(db.revisions.get(rev.id)!.status).toBe("applied");
    expect(db.journal.applied().map((r) => r.resource.key)).toEqual(["api", "db"]);
    expect(
      db.resources.get({ linkId: LINK, environment: "production", resourceKey: "api" }),
    ).toEqual({
      missing: [],
      lastDeploy: { commandId: "c3", commitSha: "a".repeat(40), ok: true, finishedAt: 9 },
    });
    // A repeated report changes nothing.
    expect(db.journal.record("srv_a", report("c3", "deploy", true))._tag).toBe("ignored");
  });

  test("reports from another server, or for unknown commands, are not ours", () => {
    const { db } = open();
    const rev = applying(db, { api: app("api") });
    db.journal.stage(rev, { ...noStage, ops: [op("op_1", "api", "deploy")] });
    db.journal.enqueued("op_1", "c1");
    expect(db.journal.record("srv_b", report("c1", "deploy", true))._tag).toBe("unknown");
    expect(db.journal.record("srv_a", report("c9", "deploy", true))._tag).toBe("unknown");
  });

  test("a report that arrives before the command id is recorded finds its op", () => {
    const { db } = open();
    const rev = applying(db, { api: app("api") });
    db.journal.stage(rev, {
      ...noStage,
      deploy: [record(rev.id, app("api"))],
      ops: [op("op_1", "api", "deploy")],
    });
    const early = report("c1", "deploy", true, { revisionId: rev.id, groupId: "api-production" });
    expect(db.journal.record("srv_a", early)._tag).toBe("succeeded");
    // The enqueue result arrives later and does not reopen the op.
    db.journal.enqueued("op_1", "c1");
    expect(db.journal.settle(rev.id).done).toBe(true);
  });

  test("a failed op fails the revision, cancels open ops and drops pending records", () => {
    const { db } = open();
    const rev = applying(db, { api: app("api"), web: app("web") });
    db.journal.stage(rev, {
      ...noStage,
      deploy: [record(rev.id, app("api")), record(rev.id, app("web"))],
      ops: [
        op("op_1", "api", "build", "next"),
        op("op_2", "web", "deploy"),
        op("op_3", "x", "remove"),
      ],
    });
    db.journal.enqueued("op_1", "c1");
    db.journal.enqueued("op_2", "c2");
    const failed = db.journal.record("srv_a", report("c1", "build", false));
    if (failed._tag !== "failed") throw new Error(failed._tag);
    expect(failed.cancel).toEqual([{ serverId: "srv_a", commandId: "c2" }]);
    expect(failed.revision).toMatchObject({
      status: "failed",
      error: "build of api failed (failed: exit 1)",
    });
    expect(db.journal.isPending("op_3")).toBe(false);
    expect(
      db.resources.get({ linkId: LINK, environment: "production", resourceKey: "api" }).lastDeploy
        ?.ok,
    ).toBe(false);
    // Late success of a cancelled op neither applies nor revives anything.
    expect(db.journal.record("srv_a", report("c2", "deploy", true))._tag).toBe("ignored");
    expect(db.journal.settle(rev.id)).toEqual({ done: false, backupsChanged: false });
    expect(db.journal.applied()).toEqual([]);
    // Failing an ended revision does nothing.
    expect(db.journal.fail(rev.id, "again")).toBeUndefined();
    expect(db.revisions.get(rev.id)!.error).toBe("build of api failed (failed: exit 1)");
  });

  test("removing with deleteData forgets secrets; a rename keeps them", () => {
    const { db } = open();
    const first = applying(db, { old: postgres("old"), gone: postgres("gone") });
    db.journal.stage(first, {
      ...noStage,
      generated: [
        { resourceKey: "old", name: "__password", sealed: "pw-old" },
        { resourceKey: "gone", name: "__password", sealed: "pw-gone" },
      ],
      deploy: [record(first.id, postgres("old")), record(first.id, postgres("gone"))],
    });
    expect(db.journal.settle(first.id).done).toBe(true);

    const ref = (resourceKey: string) => ({ linkId: LINK, environment: "production", resourceKey });
    db.journal.inherit(ref("new"), { generated: { __password: "pw-new", OTHER: "x" } });
    db.journal.inherit(ref("new"), { generated: { __password: "ignored" } });
    expect(db.journal.generated(ref("new"))).toEqual({ __password: "pw-new", OTHER: "x" });

    const rev = db.revisions.open(draft({ new: postgres("new") }, { destructive: true }));
    const approved = db.revisions.transition(rev.id, {
      _tag: "approve",
      by: "u_1",
      deleteData: true,
    });
    db.journal.stage(approved, {
      ...noStage,
      deploy: [record(rev.id, postgres("new"))],
      remove: ["gone"],
      forget: ["old"],
    });
    expect(db.journal.settle(rev.id).done).toBe(true);
    expect(db.journal.applied().map((r) => r.resource.key)).toEqual(["new"]);
    expect(db.journal.generated(ref("gone"))).toEqual({});
    expect(db.journal.generated(ref("old"))).toEqual({ __password: "pw-old" });
  });

  test("domains are replaced per staged change", () => {
    const { db } = open();
    const rev = applying(db, { api: app("api") });
    const domain = (hostname: string, path = "") => ({
      hostname,
      path,
      linkId: LINK,
      environment: "production",
      resourceKey: "api",
      serverId: "srv_a",
      hostPort: 20000,
    });
    db.journal.stage(rev, {
      ...noStage,
      domains: { drop: [], put: [domain("a.acme.com"), domain("a.acme.com", "/x")] },
    });
    db.journal.stage(rev, {
      ...noStage,
      domains: { drop: [domain("a.acme.com", "/x")], put: [domain("b.acme.com")] },
    });
    expect(db.journal.domains().map((d) => `${d.hostname}${d.path}`)).toEqual([
      "a.acme.com",
      "b.acme.com",
    ]);
  });
});

describe("backups", () => {
  test("applying a database schedules its backups; finishing a run records it", () => {
    const { db } = open();
    const spec = postgres("db", {
      backups: [{ frequency: "hourly", s3Storage: "r2", retention: 1 }],
    });
    const rev = db.revisions.transition(db.revisions.open(draft({ db: spec })).id, {
      _tag: "apply",
    });
    db.journal.stage(rev, { ...noStage, deploy: [record(rev.id, spec)] });
    db.journal.settle(rev.id);
    expect(db.backups.earliest()).toBe(Date.UTC(2026, 10, 28, 13, 0, 0));

    const ref = { linkId: LINK, environment: "production", resourceKey: "db" };
    db.backups.started("c1", { ...ref, objectKey: "k1" });
    expect(db.backups.finished(report("c9", "backup", true))).toBeUndefined();
    expect(db.backups.finished(report("c1", "backup", true))).toEqual({ ...ref, objectKey: "k1" });
    expect(db.resources.get(ref).lastBackup).toEqual({ ok: true, at: 5, objectKey: "k1" });
    expect(db.backups.finished(report("c1", "backup", true))).toBeUndefined();
  });
});

describe("settings", () => {
  test("defaults before anything is set", () => {
    const { db } = open();
    expect(db.settings.read()).toEqual({
      teamId: "",
      name: "",
      templatesFailedAt: 0,
      defaultBranches: new Map(),
    });
  });

  test("updates are typed and Cloudflare is set and cleared as a pair", () => {
    const { db, storage } = open();
    db.settings.update({
      teamId: "t_1",
      name: "Acme",
      cloudflare: { sealedToken: "sealed", accountId: "acc" },
      defaultBranch: { repository: "acme/api", branch: "trunk", at: 3 },
    });
    expect(db.settings.read()).toMatchObject({
      teamId: "t_1",
      name: "Acme",
      cloudflare: { sealedToken: "sealed", accountId: "acc" },
      defaultBranches: new Map([["acme/api", { branch: "trunk", at: 3 }]]),
    });
    db.settings.update({ cloudflare: null });
    expect(db.settings.read().cloudflare).toBeUndefined();
    // Stored under the keys existing Durable Objects already have.
    expect(storage.db.query("SELECT k FROM kv ORDER BY k").all()).toEqual([
      { k: "default_branch:acme/api" },
      { k: "team_id" },
      { k: "team_name" },
    ]);
  });

  test("replacing the template catalog records when it was fetched", () => {
    const { db } = open();
    const entry = { slug: "ghost", compose: "x", tags: [] };
    db.templates.replace(new Map([["ghost", entry]]));
    expect(db.templates.entry("ghost")).toEqual(entry);
    expect(db.templates.entry("other")).toBeUndefined();
    expect(db.settings.read().templatesFetchedAt).toBe(Date.UTC(2026, 10, 28, 12, 0, 0));
  });
});

describe("links", () => {
  test("removing a link drops what other modules keep for it", () => {
    const { db } = open();
    const ref = { linkId: LINK, environment: "production", resourceKey: "api" };
    db.revisions.open(draft({ api: app("api") }));
    db.variables.set({ ...ref, scope: "resource", key: "K" }, "sealed");
    db.variables.set(
      { scope: "team", linkId: "", environment: "", resourceKey: "", key: "T" },
      "s",
    );
    db.resources.update(ref, { missing: ["K"] });
    db.journal.inherit(ref, { generated: { G: "g" } });
    db.links.remove(LINK);
    expect(db.links.list()).toEqual([]);
    expect(db.revisions.list(10)).toEqual([]);
    expect(db.variables.list().map((v) => v.key)).toEqual(["T"]);
    expect(db.resources.get(ref)).toEqual({ missing: [] });
    expect(db.journal.generated(ref)).toEqual({});
  });
});
