/** Pushes and pull requests -> revisions and plans; approvals and held revisions. */
import type {
  ApplicationResource,
  Change,
  ConfigError,
  ResolvedEnvironment,
  ServiceResource,
} from "@clify/config";
import { Effect } from "effect";
import type { ChangeSummary, Link, PullRequestEvent, PushEvent, UserId } from "../contracts.ts";
import { Github, normalizeRepository } from "../lib/github.ts";
import { applyRevision, commitStatus, deployKeys } from "./apply.ts";
import { KV, jsonOr, type TeamEffect } from "./common.ts";
import { templateEntry } from "./catalog.ts";
import { ConfigLib, Runtime, TeamContext, TemplatesLib, teamError } from "./services.ts";
import type { RevisionRecord } from "./store.ts";
import { variableContext } from "./variables.ts";

const DEFAULT_BRANCH_TTL_MS = 24 * 60 * 60 * 1000;

const configMessage = (e: ConfigError) =>
  e.issues.length === 0
    ? "invalid coolify.json"
    : e.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");

const githubError = (e: { message: string }) => teamError(e.message);

export const defaultBranch = (link: Link) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const github = yield* Github;
    const cached = jsonOr<{ branch: string; at: number } | null>(
      store.get(KV.defaultBranch(link.repository)),
      null,
    );
    if (cached && runtime.now() - cached.at < DEFAULT_BRANCH_TTL_MS) return cached.branch;
    const branch = yield* github
      .defaultBranch(link.installationId, link.repository)
      .pipe(Effect.mapError(githubError));
    store.set(KV.defaultBranch(link.repository), JSON.stringify({ branch, at: runtime.now() }));
    return branch;
  });

const summarize = (changes: ReadonlyArray<Change>): ChangeSummary[] =>
  changes.map((c) => ({
    resourceKey: c.resourceKey,
    action: c.action,
    destructive: c.destructive,
    fields: [...c.fields],
    ...(c.from !== undefined ? { from: c.from } : {}),
  }));

/** Applications whose source is the pushed repository and branch. */
export const appsBuiltFrom = (
  resolved: ResolvedEnvironment,
  linkRepository: string,
  repository: string,
  branch: string,
): string[] =>
  Object.values(resolved.resources)
    .filter((r): r is ApplicationResource => r.type === "application")
    .filter(
      (app) =>
        normalizeRepository(app.source.repository ?? linkRepository) === repository &&
        (app.source.branch ?? resolved.branch) === branch,
    )
    .map((app) => app.key);

/**
 * Variables a service's Compose file requires (`${X:?}`). A template or Compose problem is
 * not reported here: the apply fails with the real error.
 */
const composeRequired = (service: ServiceResource) =>
  Effect.gen(function* () {
    const templates = yield* TemplatesLib;
    let compose = service.compose;
    let port: number | undefined;
    if (service.template !== undefined) {
      const entry = yield* templateEntry(service.template);
      compose = entry.compose;
      port = entry.port;
    }
    if (compose === undefined) return [];
    const slug = service.template;
    const analysis = yield* templates.analyzeCompose(
      compose,
      port,
      slug === undefined ? {} : { slug },
    );
    return analysis.required;
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

/**
 * Missing variables per resource of the environment, stored for the status page. Returns
 * the ones of resources this revision deploys, as `<resourceKey>.<VAR>`.
 */
export const computeMissing = (
  linkId: string,
  revision: Pick<RevisionRecord, "resolved" | "changes" | "rebuild">,
  persist = true,
) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const config = yield* ConfigLib;
    const deploying = new Set(deployKeys(revision));
    const out: string[] = [];
    for (const [key, resource] of Object.entries(revision.resolved.resources)) {
      const context = yield* variableContext({
        linkId,
        environment: revision.resolved.name,
        resourceKey: key,
        resources: revision.resolved.resources,
        planOnly: true,
      });
      const resolved = config.resolveVariables(resource.env, context);
      const missing = [...resolved.missing];
      if (resource.type === "service") {
        for (const name of yield* composeRequired(resource)) {
          const set = resolved.env[name] !== undefined || resolved.secretEnv[name] !== undefined;
          if (!set && !missing.includes(name)) missing.push(name);
        }
      }
      if (persist) store.setMissing(linkId, revision.resolved.name, key, missing);
      if (deploying.has(key)) out.push(...missing.map((m) => `${key}.${m}`));
    }
    return out;
  });

const missingMessage = (missing: ReadonlyArray<string>) =>
  `Missing required variables: ${missing.join(", ")}. Set them in the variables page; the plan applies once they are set.`;

/** Creates the revision, supersedes older waiting ones, and applies it unless it must wait. */
const createRevision = (input: {
  link: Link;
  resolved: ResolvedEnvironment;
  repository: string;
  branch: string;
  commitSha: string;
  changes: ChangeSummary[];
  destructive: boolean;
  rebuild: string[];
}): TeamEffect<RevisionRecord> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const now = runtime.now();
    const draft = {
      resolved: input.resolved,
      changes: input.changes,
      rebuild: input.rebuild,
    };
    const missing = yield* computeMissing(input.link.id, draft);
    const revision = store.transaction(() => {
      const rev = store.insertRevision({
        id: runtime.randomId("rev"),
        linkId: input.link.id,
        environment: input.resolved.name,
        repository: input.repository,
        branch: input.branch,
        commitSha: input.commitSha,
        status: "planning",
        changes: input.changes,
        destructive: input.destructive,
        resolved: input.resolved,
        rebuild: input.rebuild,
        missing,
        deleteData: false,
        createdAt: now,
      });
      store.supersede(input.link.id, input.resolved.name, rev.id, now);
      return rev;
    });
    if (missing.length > 0) {
      store.updateRevision(
        revision.id,
        { status: "awaiting_approval", error: missingMessage(missing) },
        now,
      );
      yield* commitStatus(revision, "pending", `Waiting for variables: ${missing.join(", ")}`);
    } else if (input.destructive) {
      store.updateRevision(revision.id, { status: "awaiting_approval" }, now);
      yield* commitStatus(revision, "pending", "Destructive changes are waiting for approval");
    } else {
      yield* commitStatus(revision, "pending", "Applying");
      yield* applyRevision(revision.id);
    }
    return store.revision(revision.id) ?? revision;
  });

/** Plans one link at a commit of `branch`. Returns null when no environment tracks the branch. */
const planLink = (link: Link, branch: string, commitSha: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const github = yield* Github;
    const config = yield* ConfigLib;
    const text = yield* github
      .fileAt(link.installationId, link.repository, link.path, commitSha)
      .pipe(Effect.mapError(githubError));
    if (text === null) return null;
    const parsed = yield* Effect.result(config.parseConfig(text));
    if (parsed._tag === "Failure") {
      const message = `${link.path}: ${configMessage(parsed.failure)}`;
      const revision = store.insertRevision({
        id: runtime.randomId("rev"),
        linkId: link.id,
        environment: branch,
        repository: link.repository,
        branch,
        commitSha,
        status: "failed",
        changes: [],
        destructive: false,
        resolved: { name: branch, branch, resources: {}, moved: [] },
        rebuild: [],
        missing: [],
        error: message,
        deleteData: false,
        createdAt: runtime.now(),
      });
      yield* commitStatus(revision, "failure", message);
      return null;
    }
    const base = yield* defaultBranch(link);
    const resolved = yield* config
      .resolveEnvironment(parsed.success, branch, base)
      .pipe(Effect.mapError((e) => teamError(`${link.path}: ${configMessage(e)}`)));
    if (resolved === null) return null;
    const applied = store.applied(link.id, resolved.name).map((r) => r.resource);
    const plan = config.planEnvironment(applied, resolved);
    const changes = summarize(plan.changes);
    const changed = new Set(changes.map((c) => c.resourceKey));
    const rebuild = appsBuiltFrom(resolved, link.repository, link.repository, branch).filter(
      (k) => !changed.has(k),
    );
    return yield* createRevision({
      link,
      resolved,
      repository: link.repository,
      branch,
      commitSha,
      changes,
      destructive: plan.destructive || changes.some((c) => c.destructive),
      rebuild,
    });
  });

export const onPush = (event: PushEvent): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    if (event.deleted) return;
    const repository = normalizeRepository(event.repository);
    const handled = new Set<string>();
    for (const link of store.linksForRepository(repository)) {
      if (link.installationId !== event.installationId) continue;
      const revision = yield* planLink(link, event.branch, event.after);
      if (revision) handled.add(`${link.id}\u0000${revision.environment}`);
    }

    // Applications elsewhere whose source is this repository and branch are rebuilt from
    // their applied spec, even when no environment of their own repository tracks the push.
    const groups = new Map<string, { linkId: string; environment: string; keys: string[] }>();
    for (const record of store.applied()) {
      if (record.resource.type !== "application") continue;
      const id = `${record.linkId}\u0000${record.environment}`;
      if (handled.has(id)) continue;
      const link = store.link(record.linkId);
      const app = record.resource.spec as ApplicationResource;
      if (!link || link.installationId !== event.installationId) continue;
      if (normalizeRepository(app.source.repository ?? link.repository) !== repository) continue;
      if ((app.source.branch ?? record.branch) !== event.branch) continue;
      const group = groups.get(id) ?? {
        linkId: record.linkId,
        environment: record.environment,
        keys: [],
      };
      group.keys.push(record.resource.key);
      groups.set(id, group);
    }
    for (const group of groups.values()) {
      const link = store.link(group.linkId) as Link;
      const records = store.applied(group.linkId, group.environment);
      const resolved: ResolvedEnvironment = {
        name: group.environment,
        branch: records[0]?.branch ?? event.branch,
        resources: Object.fromEntries(records.map((r) => [r.resource.key, r.resource.spec])),
        moved: [],
      };
      yield* createRevision({
        link,
        resolved,
        repository,
        branch: event.branch,
        commitSha: event.after,
        changes: [],
        destructive: false,
        rebuild: group.keys,
      });
    }
  });

export const replan = (linkId: string): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const github = yield* Github;
    const config = yield* ConfigLib;
    const link = store.link(linkId);
    if (!link) return yield* teamError("unknown link");
    const base = yield* defaultBranch(link);
    const head = yield* github
      .branchHead(link.installationId, link.repository, base)
      .pipe(Effect.mapError(githubError));
    if (head === null) return yield* teamError(`branch ${base} does not exist`);
    const text = yield* github
      .fileAt(link.installationId, link.repository, link.path, head)
      .pipe(Effect.mapError(githubError));
    if (text === null) return yield* teamError(`${link.path} does not exist on ${base}`);
    const file = yield* config
      .parseConfig(text)
      .pipe(Effect.mapError((e) => teamError(`${link.path}: ${configMessage(e)}`)));
    const branches = new Set(Object.values(file.environments).map((e) => e.branch));
    if (branches.size === 0) branches.add(base);
    for (const branch of branches) {
      const sha =
        branch === base
          ? head
          : yield* github
              .branchHead(link.installationId, link.repository, branch)
              .pipe(Effect.mapError(githubError));
      if (sha === null) continue;
      yield* planLink(link, branch, sha);
    }
  });

// ---------------------------------------------------------------------------
// Pull requests
// ---------------------------------------------------------------------------

const cell = (value: string) => value.replace(/\|/g, "\\|").replace(/`/g, "'").replace(/\n/g, " ");

export const commentMarker = (linkId: string) => `<!-- clify:plan:${linkId} -->`;

/** Markdown plan comment. Shows resource keys, actions and field paths, never values. */
export const planComment = (input: {
  path: string;
  environment: string | null;
  baseBranch: string;
  headSha: string;
  changes: ReadonlyArray<ChangeSummary>;
  missing: ReadonlyArray<string>;
  error?: string;
}): string => {
  const lines: string[] = [];
  const target = input.environment === null ? "" : ` for \`${cell(input.environment)}\``;
  lines.push(
    `### clify plan${target} (\`${cell(input.path)}\` at \`${input.headSha.slice(0, 7)}\`)`,
  );
  lines.push("");
  if (input.error !== undefined) {
    lines.push(`The plan failed: ${cell(input.error)}`);
    return lines.join("\n");
  }
  if (input.environment === null) {
    lines.push(`No environment tracks \`${cell(input.baseBranch)}\`; merging deploys nothing.`);
    return lines.join("\n");
  }
  if (input.changes.length === 0) {
    lines.push("No changes.");
  } else {
    const destructive = input.changes.filter((c) => c.destructive).length;
    lines.push(
      `${input.changes.length} change${input.changes.length === 1 ? "" : "s"}` +
        (destructive > 0 ? `, ${destructive} destructive (needs approval after merge)` : ""),
    );
    lines.push("");
    lines.push("| Resource | Action | Destructive | Fields |");
    lines.push("| --- | --- | --- | --- |");
    for (const c of input.changes) {
      const fields = c.fields.length === 0 ? "" : c.fields.map((f) => `\`${cell(f)}\``).join(", ");
      lines.push(
        `| \`${cell(c.resourceKey)}\` | ${c.action} | ${c.destructive ? "yes" : "no"} | ${fields} |`,
      );
    }
  }
  if (input.missing.length > 0) {
    lines.push("");
    lines.push(
      `Missing variables (set them before merging): ${input.missing.map((m) => `\`${cell(m)}\``).join(", ")}`,
    );
  }
  return lines.join("\n");
};

export const onPullRequest = (event: PullRequestEvent): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const github = yield* Github;
    const config = yield* ConfigLib;
    const repository = normalizeRepository(event.repository);
    for (const link of store.linksForRepository(repository)) {
      if (link.installationId !== event.installationId) continue;
      const text = yield* github
        .fileAt(link.installationId, link.repository, link.path, event.headSha)
        .pipe(Effect.mapError(githubError));
      if (text === null) continue;
      const base = { path: link.path, baseBranch: event.baseBranch, headSha: event.headSha };
      const body = yield* Effect.gen(function* () {
        const file = yield* config.parseConfig(text);
        const branch = yield* defaultBranch(link);
        const resolved = yield* config.resolveEnvironment(file, event.baseBranch, branch);
        if (resolved === null) {
          return planComment({ ...base, environment: null, changes: [], missing: [] });
        }
        const applied = store.applied(link.id, resolved.name).map((r) => r.resource);
        const plan = config.planEnvironment(applied, resolved);
        const changes = summarize(plan.changes);
        const missing = yield* computeMissing(
          link.id,
          {
            resolved,
            changes,
            rebuild: appsBuiltFrom(resolved, link.repository, link.repository, resolved.branch),
          },
          false,
        );
        return planComment({ ...base, environment: resolved.name, changes, missing });
      }).pipe(
        Effect.catchTag("ConfigError", (e) =>
          Effect.succeed(
            planComment({
              ...base,
              environment: null,
              changes: [],
              missing: [],
              error: configMessage(e),
            }),
          ),
        ),
      );
      yield* github
        .upsertPullRequestComment(
          link.installationId,
          link.repository,
          event.number,
          commentMarker(link.id),
          body,
        )
        .pipe(Effect.mapError(githubError));
    }
  });

// ---------------------------------------------------------------------------
// Approvals and held revisions
// ---------------------------------------------------------------------------

export const approve = (revisionId: string, by: UserId, deleteData: boolean): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const revision = store.revision(revisionId);
    if (!revision) return yield* teamError("unknown revision");
    if (revision.status !== "awaiting_approval") {
      return yield* teamError(`revision is ${revision.status}, not awaiting approval`);
    }
    const latest = store.latestRevision(revision.linkId, revision.environment);
    if (latest?.id !== revision.id) {
      store.updateRevision(revision.id, { status: "superseded" }, runtime.now());
      return yield* teamError("a newer revision exists for this environment; approve that one");
    }
    const missing = yield* computeMissing(revision.linkId, revision);
    if (missing.length > 0) {
      store.updateRevision(revision.id, { missing, error: missingMessage(missing) }, runtime.now());
      return yield* teamError(missingMessage(missing));
    }
    store.updateRevision(
      revision.id,
      { missing: [], error: null, deleteData, decidedBy: by },
      runtime.now(),
    );
    yield* applyRevision(revision.id);
  });

export const reject = (revisionId: string, by: UserId): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const revision = store.revision(revisionId);
    if (!revision) return yield* teamError("unknown revision");
    if (revision.status !== "awaiting_approval") {
      return yield* teamError(`revision is ${revision.status}, not awaiting approval`);
    }
    store.updateRevision(revision.id, { status: "rejected", decidedBy: by }, runtime.now());
    yield* commitStatus(revision, "failure", "Rejected");
  });

/** After a variable changes: release revisions that were only waiting for variables. */
export const recheckHeld: TeamEffect<void> = Effect.gen(function* () {
  const { store } = yield* TeamContext;
  const runtime = yield* Runtime;
  for (const revision of store.revisionsWithStatus("awaiting_approval")) {
    if (revision.missing.length === 0) continue;
    const missing = yield* computeMissing(revision.linkId, revision);
    if (missing.length > 0) {
      store.updateRevision(revision.id, { missing, error: missingMessage(missing) }, runtime.now());
      continue;
    }
    store.updateRevision(revision.id, { missing: [], error: null }, runtime.now());
    if (!revision.destructive) yield* applyRevision(revision.id);
    else yield* commitStatus(revision, "pending", "Destructive changes are waiting for approval");
  }
});
