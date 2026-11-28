/**
 * Applying a revision. Everything the control plane can check happens before the first
 * command is enqueued: servers, the same-server rule, variables, lowering, ports, domain
 * claims and Cloudflare routes. A failure releases what was claimed and fails the revision.
 * Applied state is recorded per resource when its commands succeed.
 */
import type {
  ApplicationResource,
  DatabaseResource,
  EnvVarSpec,
  Resource,
  ServiceResource,
} from "@clify/config";
import type { Command, Group, Name } from "@clify/protocol";
import { Effect } from "effect";
import type { CommandReport, Link, PortAssignment, ServerId } from "../contracts.ts";
import type { IngressRoute } from "../lib/cloudflare.ts";
import { Github, normalizeRepository, tarballUrl } from "../lib/github.ts";
import { syncBackups, rescheduleAlarm } from "./backups.ts";
import { templateEntry } from "./catalog.ts";
import {
  alert,
  cloudflareCall,
  cloudflareCredentials,
  decrypt,
  encrypt,
  envNetworkFor,
  groupIdFor,
  sanitizeName,
  type TeamEffect,
} from "./common.ts";
import {
  ConfigLib,
  Directory,
  Runtime,
  Servers,
  TeamContext,
  TemplatesLib,
  rpc,
  teamError,
} from "./services.ts";
import type { AppliedRecord, DomainRecord, OpRecord, RevisionRecord } from "./store.ts";
import {
  type Connection,
  connectionPurpose,
  generatedPurpose,
  loadConnection,
  loadGenerated,
  variableContext,
} from "./variables.ts";

export const TIMEOUTS = { build: 1800, deploy: 900, remove: 300, tunnel: 120 } as const;

const DATABASE_TYPES = new Set(["postgresql", "redis"]);
const isDatabase = (r: Resource): r is DatabaseResource => DATABASE_TYPES.has(r.type);

/** Resource keys that a revision deploys: changed (not removed) plus rebuilt applications. */
export const deployKeys = (revision: Pick<RevisionRecord, "changes" | "rebuild" | "resolved">) => {
  const keys = new Set<string>();
  for (const c of revision.changes) if (c.action !== "remove") keys.add(c.resourceKey);
  for (const k of revision.rebuild) keys.add(k);
  return [...keys].filter((k) => revision.resolved.resources[k] !== undefined);
};

const ORDER: Record<Resource["type"], number> = {
  postgresql: 0,
  redis: 0,
  service: 1,
  application: 2,
};

/** Databases referenced as `resource.<key>.*` by this resource's variables. */
export const referencedDatabases = (
  resource: Resource,
  resources: Readonly<Record<string, Resource>>,
): string[] => {
  const out = new Set<string>();
  for (const spec of Object.values(resource.env as Readonly<Record<string, EnvVarSpec>>)) {
    if (spec.kind !== "ref") continue;
    const match = spec.ref.match(/^resource\.([^.]+)\./);
    const target = match?.[1] ? resources[match[1]] : undefined;
    if (match?.[1] && target && isDatabase(target)) out.add(match[1]);
  }
  return [...out];
};

export const hostnameOf = (url: string): { hostname: string; port?: number } => {
  const parsed = new URL(url.includes("://") ? url : `https://${url}`);
  return parsed.port === ""
    ? { hostname: parsed.hostname.toLowerCase() }
    : { hostname: parsed.hostname.toLowerCase(), port: Number(parsed.port) };
};

const configMessage = (e: { readonly issues: ReadonlyArray<{ path: string; message: string }> }) =>
  e.issues.length === 0
    ? "invalid configuration"
    : e.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");

// ---------------------------------------------------------------------------
// Commit statuses
// ---------------------------------------------------------------------------

export const revisionUrl = (publicUrl: string, revisionId: string) =>
  `${publicUrl}/approvals#${revisionId}`;

export const commitStatus = (
  revision: Pick<RevisionRecord, "id" | "linkId" | "environment" | "repository" | "commitSha">,
  state: "pending" | "success" | "failure",
  description: string,
) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const github = yield* Github;
    const link = store.link(revision.linkId);
    if (!link || revision.commitSha === "") return;
    yield* github.setCommitStatus(link.installationId, revision.repository, revision.commitSha, {
      state,
      description,
      targetUrl: revisionUrl(runtime.publicUrl, revision.id),
      context: `clify/${revision.environment}`,
    });
  }).pipe(Effect.ignore);

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

interface PlannedCommand {
  readonly resourceKey: string;
  readonly serverId: ServerId;
  readonly groupId: string;
  readonly command: Command;
  readonly timeoutSec: number;
  readonly commitSha: string;
  /** For a build: the deploy to enqueue when it succeeds. */
  readonly next?: Command;
}

interface Claimed {
  hostnames: string[];
  dnsCreated: Array<{ hostname: string }>;
  ingress: Map<ServerId, ReadonlyArray<IngressRoute>>;
  newGroups: Array<{ serverId: ServerId; groupId: string }>;
}

const routesOf = (domains: ReadonlyArray<DomainRecord>, serverId: ServerId): IngressRoute[] =>
  domains
    .filter((d) => d.serverId === serverId)
    .map((d) => ({
      hostname: d.hostname,
      hostPort: d.hostPort,
      ...(d.path === "" ? {} : { path: d.path }),
    }));

const sameRoutes = (a: ReadonlyArray<IngressRoute>, b: ReadonlyArray<IngressRoute>) => {
  const key = (r: ReadonlyArray<IngressRoute>) =>
    JSON.stringify([...r].map((x) => `${x.hostname}${x.path ?? ""}=${x.hostPort}`).sort());
  return key(a) === key(b);
};

const rollback = (claimed: Claimed) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const directory = yield* Directory;
    const servers = yield* Servers;
    const creds = yield* cloudflareCredentials.pipe(Effect.orElseSucceed(() => null));
    if (creds) {
      for (const [serverId, routes] of claimed.ingress) {
        const tunnelId = store.server(serverId)?.tunnelId;
        if (!tunnelId) continue;
        yield* cloudflareCall((cf) => cf.putIngress(creds, tunnelId, routes)).pipe(Effect.ignore);
      }
      for (const { hostname } of claimed.dnsCreated) {
        yield* cloudflareCall((cf) => cf.deleteCname(creds, hostname)).pipe(Effect.ignore);
      }
    }
    if (claimed.hostnames.length > 0) {
      yield* rpc("release domains", () =>
        directory.releaseDomains(store.get("team_id") ?? "", claimed.hostnames),
      ).pipe(Effect.ignore);
    }
    for (const { serverId, groupId } of claimed.newGroups) {
      yield* rpc("release ports", () => servers.get(serverId).releasePorts(groupId)).pipe(
        Effect.ignore,
      );
    }
  });

/** A renamed resource keeps its generated values (a database password must match its volume). */
const copyGenerated = (linkId: string, environment: string, from: string, to: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const existing = store.generated(linkId, environment, to);
    const values = yield* loadGenerated(linkId, environment, from);
    for (const [name, value] of Object.entries(values)) {
      if (existing[name] !== undefined) continue;
      const sealed = yield* encrypt(value, ...generatedPurpose(linkId, environment, to, name));
      store.putGenerated(linkId, environment, to, name, sealed);
    }
    const connection = yield* loadConnection(linkId, environment, from);
    if (connection && !store.connection(linkId, environment, to)) {
      const internalUrl = yield* encrypt(
        connection.internalUrl,
        ...connectionPurpose(linkId, environment, to),
      );
      store.putConnection(linkId, environment, to, { ...connection, internalUrl });
    }
  });

const prepare = (revision: RevisionRecord, link: Link, claimed: Claimed) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const config = yield* ConfigLib;
    const templates = yield* TemplatesLib;
    const github = yield* Github;
    const directory = yield* Directory;
    const servers = yield* Servers;
    const env = revision.resolved;
    const environment = env.name;
    const teamId = store.get("team_id") ?? "";
    const knownServers = new Map(store.servers().map((s) => [s.id, s]));
    const applied = new Map(store.applied(link.id, environment).map((r) => [r.resource.key, r]));

    // Renames keep the group (and with it the volumes) of the old key.
    const renamedFrom = new Map<string, string>();
    for (const { from, to } of env.moved) {
      if (applied.has(from) && !applied.has(to) && env.resources[to]) renamedFrom.set(to, from);
    }
    const renameSources = new Set(renamedFrom.values());
    for (const [to, from] of renamedFrom) yield* copyGenerated(link.id, environment, from, to);

    if (!knownServers.has(link.defaultServerId)) {
      return yield* teamError(`the link's default server ${link.defaultServerId} no longer exists`);
    }
    const serverOf = (key: string, resource: Resource) =>
      Effect.gen(function* () {
        if (resource.server === undefined) return link.defaultServerId;
        const server = store.serverByName(resource.server);
        if (!server) {
          return yield* teamError(`resource ${key}: no server named "${resource.server}"`);
        }
        return server.id;
      });

    const serverFor = new Map<string, ServerId>();
    for (const [key, resource] of Object.entries(env.resources)) {
      serverFor.set(key, yield* serverOf(key, resource));
    }

    // Decision 13: an app and the databases it uses run on the same server.
    for (const [key, resource] of Object.entries(env.resources)) {
      if (isDatabase(resource)) continue;
      for (const db of referencedDatabases(resource, env.resources)) {
        if (serverFor.get(db) !== serverFor.get(key)) {
          const name = (id: ServerId | undefined) => knownServers.get(id ?? "")?.name ?? id;
          return yield* teamError(
            `resource ${key} uses database ${db}, but they are on different servers (${name(serverFor.get(key))} and ${name(serverFor.get(db))}); an app and its databases must share a server`,
          );
        }
      }
    }

    const toDeploy = deployKeys(revision)
      .map((key) => ({ key, resource: env.resources[key] as Resource }))
      .sort((a, b) => ORDER[a.resource.type] - ORDER[b.resource.type]);
    const removals = revision.changes
      .filter((c) => c.action === "remove" && !renameSources.has(c.resourceKey))
      .map((c) => applied.get(c.resourceKey))
      .filter((r): r is AppliedRecord => r !== undefined);
    const replaced = new Set(
      revision.changes.filter((c) => c.action === "replace").map((c) => c.resourceKey),
    );

    const groupFor = new Map<string, string>();
    for (const { key } of toDeploy) {
      const previous = applied.get(renamedFrom.get(key) ?? key);
      const groupId = previous?.groupId ?? groupIdFor(key, environment);
      const serverId = serverFor.get(key) as ServerId;
      const clash = store
        .applied()
        .find(
          (r) =>
            r.groupId === groupId &&
            r.serverId === serverId &&
            !(r.linkId === link.id && r.environment === environment),
        );
      if (clash) {
        return yield* teamError(
          `resource ${key}: group ${groupId} already runs on this server for another repository link`,
        );
      }
      groupFor.set(key, groupId);
    }

    const commands: PlannedCommand[] = [];
    const removeCommand = (
      key: string,
      serverId: ServerId,
      groupId: string,
      deleteVolumes: boolean,
    ) =>
      commands.push({
        resourceKey: key,
        serverId,
        groupId,
        command: { _tag: "remove", groupId: groupId as Name, deleteVolumes },
        timeoutSec: TIMEOUTS.remove,
        commitSha: revision.commitSha,
      });

    for (const r of removals) {
      removeCommand(r.resource.key, r.serverId, r.groupId, revision.deleteData);
    }
    for (const { key } of toDeploy) {
      const previous = applied.get(renamedFrom.get(key) ?? key);
      if (!previous) continue;
      const serverId = serverFor.get(key) as ServerId;
      if (previous.serverId !== serverId) {
        // Moved to another server: volumes stay on the old one.
        removeCommand(key, previous.serverId, previous.groupId, false);
      } else if (replaced.has(key)) {
        removeCommand(key, serverId, previous.groupId, revision.deleteData);
      }
    }

    const envNetwork = envNetworkFor(link.id, environment);
    const connections = new Map<string, Connection>();
    const toPersist: {
      generated: Array<{ key: string; name: string; value: string }>;
      connections: Array<{ key: string; connection: Connection }>;
      domains: Map<string, DomainRecord[]>;
      records: Map<string, AppliedRecord>;
    } = { generated: [], connections: [], domains: new Map(), records: new Map() };

    const allocate = (
      key: string,
      serverId: ServerId,
      groupId: string,
      requests: ReadonlyArray<{ container: string; containerPort: number }>,
    ) =>
      Effect.gen(function* () {
        if (requests.length === 0) return [] as ReadonlyArray<PortAssignment>;
        const fresh = !applied.has(renamedFrom.get(key) ?? key);
        const ports = yield* rpc(`allocate ports for ${key}`, () =>
          servers.get(serverId).allocatePorts(groupId, requests),
        );
        if (fresh) claimed.newGroups.push({ serverId, groupId });
        return ports;
      });

    const resolveFor = (key: string, resource: Resource) =>
      Effect.gen(function* () {
        const context = yield* variableContext({
          linkId: link.id,
          environment,
          resourceKey: key,
          resources: env.resources,
          connections,
          planOnly: false,
        });
        const variables = config.resolveVariables(resource.env, context);
        if (variables.missing.length > 0) {
          return yield* teamError(
            `resource ${key} is missing variables: ${variables.missing.join(", ")}`,
          );
        }
        for (const [name, value] of Object.entries(variables.generated)) {
          toPersist.generated.push({ key, name, value });
        }
        return variables;
      });

    const record = (
      key: string,
      resource: Resource,
      serverId: ServerId,
      groupId: string,
      container?: string,
    ): AppliedRecord => ({
      linkId: link.id,
      environment,
      resource: {
        key,
        type: resource.type,
        fingerprint: config.fingerprint(resource),
        spec: resource,
      },
      serverId,
      groupId,
      branch: env.branch,
      ...(container === undefined ? {} : { container }),
      revisionId: revision.id,
    });

    for (const { key, resource } of toDeploy) {
      const serverId = serverFor.get(key) as ServerId;
      const groupId = groupFor.get(key) as string;
      const name = groupId as Name;

      if (isDatabase(resource)) {
        const stored = yield* loadGenerated(link.id, environment, key);
        let password = stored.__password;
        if (password === undefined) {
          password = runtime.random("password", 32);
          toPersist.generated.push({ key, name: "__password", value: password });
        }
        const variables = yield* resolveFor(key, resource);
        const lowered = yield* config
          .lowerDatabase(resource, {
            groupId: name,
            envNetwork,
            revision: revision.id,
            variables,
            hostPort: () => 0,
            password,
          })
          .pipe(Effect.mapError((e) => teamError(`resource ${key}: ${configMessage(e)}`)));
        connections.set(key, lowered.connection);
        toPersist.connections.push({ key, connection: lowered.connection });
        commands.push({
          resourceKey: key,
          serverId,
          groupId,
          command: { _tag: "deploy", group: lowered.group },
          timeoutSec: TIMEOUTS.deploy,
          commitSha: revision.commitSha,
        });
        toPersist.records.set(
          key,
          record(key, resource, serverId, groupId, lowered.group.containers[0].name),
        );
        toPersist.domains.set(key, []);
        continue;
      }

      if (resource.type === "service") {
        const service = resource as ServiceResource;
        let compose = service.compose;
        let defaultPort: number | undefined;
        if (service.template !== undefined) {
          const entry = yield* templateEntry(service.template);
          compose = entry.compose;
          defaultPort = entry.port;
        }
        if (compose === undefined) {
          return yield* teamError(`resource ${key}: a service needs a template or a compose file`);
        }
        const composeText = compose;
        const fail = (e: { message: string; subject?: string }) =>
          teamError(`resource ${key}: ${e.subject ? `${e.subject}: ` : ""}${e.message}`);
        const slug = service.template;
        const analysis = yield* templates
          .analyzeCompose(composeText, defaultPort, slug === undefined ? {} : { slug })
          .pipe(Effect.mapError(fail));
        if (analysis.unsupported.length > 0) {
          return yield* teamError(
            `resource ${key} can't run under the server policy: ${analysis.unsupported.join("; ")}`,
          );
        }
        const ports = yield* allocate(
          key,
          serverId,
          groupId,
          analysis.services.flatMap((s) =>
            s.httpPorts.map((p) => ({ container: s.name, containerPort: p })),
          ),
        );
        const variables = yield* resolveFor(key, service);
        const unset = analysis.required.filter(
          (v) => variables.env[v] === undefined && variables.secretEnv[v] === undefined,
        );
        if (unset.length > 0) {
          return yield* teamError(`resource ${key} is missing variables: ${unset.join(", ")}`);
        }
        const envBy: Record<string, Record<string, string>> = {};
        const secretBy: Record<string, Record<string, string>> = {};
        for (const [name, spec] of Object.entries(service.env)) {
          const targets = spec.containers.length > 0 ? spec.containers : ["*"];
          for (const target of targets) {
            const plain = variables.env[name];
            const secret = variables.secretEnv[name];
            if (plain !== undefined) (envBy[target] ??= {})[name] = plain;
            if (secret !== undefined) (secretBy[target] ??= {})[name] = secret;
          }
        }
        const stored = yield* loadGenerated(link.id, environment, key);
        const compiled = yield* templates
          .compileService({
            groupId: name,
            resourceKey: sanitizeName(key),
            envNetwork,
            revision: revision.id,
            compose: composeText,
            ...(defaultPort === undefined ? {} : { defaultPort }),
            ...(slug === undefined ? {} : { slug }),
            stored,
            domains: Object.fromEntries(
              Object.entries(service.services).map(([svc, o]) => [svc, o.domains]),
            ),
            env: envBy,
            secretEnv: secretBy,
            memory: service.memory,
            hostPort: (svc, port) =>
              ports.find((p) => p.container === svc && p.containerPort === port)?.hostPort ?? 0,
            // Templates want letters and digits for every kind except hex.
            generate: (kind, length) => runtime.random(kind === "hex" ? "hex" : "password", length),
          })
          .pipe(Effect.mapError(fail));
        for (const [n, value] of Object.entries(compiled.generated)) {
          toPersist.generated.push({ key, name: n, value });
        }
        toPersist.domains.set(
          key,
          compiled.routes.map((r) => ({
            hostname: r.hostname.toLowerCase(),
            path: r.path ?? "",
            linkId: link.id,
            environment,
            resourceKey: key,
            serverId,
            hostPort: r.hostPort,
          })),
        );
        commands.push({
          resourceKey: key,
          serverId,
          groupId,
          command: { _tag: "deploy", group: compiled.group },
          timeoutSec: TIMEOUTS.deploy,
          commitSha: revision.commitSha,
        });
        toPersist.records.set(key, record(key, service, serverId, groupId));
        continue;
      }

      const app = resource as ApplicationResource;
      const variables = yield* resolveFor(key, app);
      const ports = yield* allocate(
        key,
        serverId,
        groupId,
        app.exposes.map((p) => ({ container: "app", containerPort: p })),
      );
      const hostPort = (containerPort: number) =>
        ports.find((p) => p.containerPort === containerPort)?.hostPort ?? 0;

      const domainRows: DomainRecord[] = [];
      for (const url of app.domains) {
        const { hostname, port } = hostnameOf(url);
        const containerPort = port ?? app.exposes[0];
        if (containerPort === undefined || hostPort(containerPort) === 0) {
          return yield* teamError(
            `resource ${key}: domain ${hostname} needs an exposed port (ports.exposes)`,
          );
        }
        domainRows.push({
          hostname,
          path: "",
          linkId: link.id,
          environment,
          resourceKey: key,
          serverId,
          hostPort: hostPort(containerPort),
        });
      }
      toPersist.domains.set(key, domainRows);

      const sourceRepository = normalizeRepository(app.source.repository ?? link.repository);
      const sourceBranch = app.source.branch ?? env.branch;
      let commitSha = revision.commitSha;
      if (sourceRepository !== revision.repository || sourceBranch !== revision.branch) {
        const head = yield* github
          .branchHead(link.installationId, sourceRepository, sourceBranch)
          .pipe(Effect.mapError((e) => teamError(`resource ${key}: ${e.message}`)));
        if (head === null) {
          return yield* teamError(
            `resource ${key}: branch ${sourceBranch} of ${sourceRepository} does not exist`,
          );
        }
        commitSha = head;
      }
      const image = `localhost/clify/${groupId}:${commitSha.slice(0, 7)}`;
      const group: Group = yield* config
        .lowerApplication(app, {
          groupId: name,
          envNetwork,
          revision: revision.id,
          variables,
          hostPort,
          image,
        })
        .pipe(Effect.mapError((e) => teamError(`resource ${key}: ${configMessage(e)}`)));
      const token = yield* github
        .installationToken(link.installationId, {
          repositories: [sourceRepository],
          permissions: { contents: "read" },
        })
        .pipe(Effect.mapError((e) => teamError(`resource ${key}: ${e.message}`)));
      commands.push({
        resourceKey: key,
        serverId,
        groupId,
        command: {
          _tag: "build",
          groupId: name,
          source: {
            tarballUrl: tarballUrl(sourceRepository, commitSha),
            token: token.token,
            commitSha,
          },
          dockerfile: app.build.dockerfile,
          context: app.build.context,
          buildArgs: { ...variables.buildArgs },
          imageTag: image,
          timeoutSec: TIMEOUTS.build,
        },
        timeoutSec: TIMEOUTS.build,
        commitSha,
        next: { _tag: "deploy", group },
      });
      toPersist.records.set(key, record(key, app, serverId, groupId));
    }

    // Domains --------------------------------------------------------------
    const current = store.domains();
    const touched = new Set([...toPersist.domains.keys(), ...removals.map((r) => r.resource.key)]);
    for (const from of renamedFrom.values()) touched.add(from);
    const owned = (d: DomainRecord) =>
      d.linkId === link.id && d.environment === environment && touched.has(d.resourceKey);
    const next = [...current.filter((d) => !owned(d)), ...[...toPersist.domains.values()].flat()];
    // A hostname belongs to one resource; that resource may route several paths on it.
    const owner = new Map<string, DomainRecord>();
    const routeKeys = new Set<string>();
    for (const d of next) {
      const other = owner.get(d.hostname);
      const same =
        other &&
        other.linkId === d.linkId &&
        other.environment === d.environment &&
        other.resourceKey === d.resourceKey;
      if (other && !same) {
        return yield* teamError(
          `domain ${d.hostname} is used by both ${other.resourceKey} and ${d.resourceKey}`,
        );
      }
      const routeKey = `${d.hostname}${d.path}`;
      if (routeKeys.has(routeKey)) {
        return yield* teamError(`domain ${routeKey} is routed twice by ${d.resourceKey}`);
      }
      routeKeys.add(routeKey);
      owner.set(d.hostname, d);
    }
    const before = new Map(current.map((d) => [d.hostname, d]));
    const added = [...owner.values()].filter((d) => !before.has(d.hostname));
    const moved = [...owner.values()].filter((d) => {
      const prev = before.get(d.hostname);
      return prev !== undefined && prev.serverId !== d.serverId;
    });
    // Rows that go away, and the hostnames that are no longer used at all.
    const dropped = current.filter((d) => !routeKeys.has(`${d.hostname}${d.path}`));
    const droppedHosts = [...new Set(dropped.map((d) => d.hostname))].filter((h) => !owner.has(h));

    const affectedServers = new Set<ServerId>();
    for (const id of new Set([...current, ...next].map((d) => d.serverId))) {
      if (!sameRoutes(routesOf(current, id), routesOf(next, id))) affectedServers.add(id);
    }
    const creds = yield* cloudflareCredentials;
    if (creds === null && (added.length > 0 || affectedServers.size > 0)) {
      return yield* teamError(
        "this revision changes public domains, but Cloudflare is not configured for the team",
      );
    }

    if (added.length > 0) {
      const hostnames = added.map((d) => d.hostname);
      const { conflicts } = yield* rpc("claim domains", () =>
        directory.claimDomains(teamId, hostnames),
      );
      const ok = hostnames.filter((h) => !conflicts.includes(h));
      claimed.hostnames.push(...ok);
      if (conflicts.length > 0) {
        return yield* teamError(`domain already used by another team: ${conflicts.join(", ")}`);
      }
    }

    if (creds) {
      for (const serverId of affectedServers) {
        const tunnelId = knownServers.get(serverId)?.tunnelId;
        if (!tunnelId) {
          return yield* teamError(`server ${serverId} has no Cloudflare tunnel`);
        }
        yield* cloudflareCall((cf) => cf.putIngress(creds, tunnelId, routesOf(next, serverId)));
        claimed.ingress.set(serverId, routesOf(current, serverId));
      }
      for (const d of [...added, ...moved]) {
        const tunnelId = knownServers.get(d.serverId)?.tunnelId as string;
        yield* cloudflareCall((cf) => cf.upsertTunnelCname(creds, d.hostname, tunnelId));
        if (!before.has(d.hostname)) claimed.dnsCreated.push({ hostname: d.hostname });
      }
    }

    return { commands, toPersist, dropped, droppedHosts, removals, renamedFrom, creds, teamId };
  });

/** Applies a revision that passed planning (and approval, if it needed one). */
export const applyRevision = (revisionId: string): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const servers = yield* Servers;
    const directory = yield* Directory;
    const revision = store.revision(revisionId);
    if (!revision) return yield* teamError("unknown revision");
    const link = store.link(revision.linkId);
    if (!link) return yield* teamError("the revision's repository link no longer exists");
    store.updateRevision(revision.id, { status: "applying", error: null }, runtime.now());

    const claimed: Claimed = { hostnames: [], dnsCreated: [], ingress: new Map(), newGroups: [] };
    const prepared = yield* Effect.result(prepare(revision, link, claimed));
    if (prepared._tag === "Failure") {
      yield* rollback(claimed);
      return yield* failRevision(revision, prepared.failure.message);
    }
    const { commands, toPersist, dropped, removals, renamedFrom } = prepared.success;

    // Persist before enqueueing so that reports find their op rows.
    const ops: Array<OpRecord & { planned: PlannedCommand }> = [];
    for (const planned of commands) {
      const id = runtime.randomId("op");
      const next = planned.next ? yield* encrypt(JSON.stringify(planned.next), "op", id) : null;
      ops.push({
        id,
        revisionId: revision.id,
        resourceKey: planned.resourceKey,
        serverId: planned.serverId,
        tag: planned.command._tag,
        groupId: planned.groupId,
        commandId: null,
        state: "pending",
        next,
        commitSha: planned.commitSha,
        planned,
      });
    }
    const sealedGenerated: Array<{ key: string; name: string; value: string }> = [];
    for (const g of toPersist.generated) {
      sealedGenerated.push({
        ...g,
        value: yield* encrypt(
          g.value,
          ...generatedPurpose(link.id, revision.environment, g.key, g.name),
        ),
      });
    }
    const sealedConnections: Array<{ key: string; connection: Connection }> = [];
    for (const c of toPersist.connections) {
      sealedConnections.push({
        key: c.key,
        connection: {
          ...c.connection,
          internalUrl: yield* encrypt(
            c.connection.internalUrl,
            ...connectionPurpose(link.id, revision.environment, c.key),
          ),
        },
      });
    }
    const now = runtime.now();
    store.transaction(() => {
      for (const g of sealedGenerated) {
        store.putGenerated(link.id, revision.environment, g.key, g.name, g.value);
      }
      for (const c of sealedConnections) {
        store.putConnection(link.id, revision.environment, c.key, c.connection);
      }
      for (const d of dropped) store.deleteDomain(d.hostname, d.path);
      for (const [, rows] of toPersist.domains) {
        for (const row of rows) store.putDomain(row);
      }
      for (const [key, rec] of toPersist.records)
        store.putPendingApplied(revision.id, key, "deploy", rec);
      for (const r of removals)
        store.putPendingApplied(revision.id, r.resource.key, "remove", null);
      for (const from of renamedFrom.values())
        store.putPendingApplied(revision.id, from, "forget", null);
      for (const op of ops) {
        const { planned: _planned, ...row } = op;
        store.insertOp(row, now);
      }
    });

    for (const op of ops) {
      // A failure report for an earlier command may have cancelled the rest.
      if (store.ops(revision.id).find((o) => o.id === op.id)?.state !== "pending") continue;
      const enqueued = yield* Effect.result(
        rpc(`enqueue ${op.tag} for ${op.resourceKey}`, () =>
          servers.get(op.serverId).enqueue({
            command: op.planned.command,
            groupId: op.groupId,
            revisionId: revision.id,
            timeoutSec: op.planned.timeoutSec,
          }),
        ),
      );
      if (enqueued._tag === "Failure") {
        store.setOp(op.id, { state: "failed" });
        return yield* failRevision(revision, enqueued.failure.message);
      }
      // A fast report may already have completed this op through the fallback lookup.
      if (store.ops(revision.id).find((o) => o.id === op.id)?.state === "pending") {
        store.setOp(op.id, { state: "enqueued", commandId: enqueued.success.commandId });
      } else {
        store.setOp(op.id, { commandId: enqueued.success.commandId });
      }
    }

    // Removed resources: their remove commands are queued ahead of any new deploy.
    for (const r of removals) {
      yield* rpc("release ports", () => servers.get(r.serverId).releasePorts(r.groupId)).pipe(
        Effect.ignore,
      );
    }
    const { droppedHosts } = prepared.success;
    if (droppedHosts.length > 0) {
      const creds = prepared.success.creds;
      if (creds) {
        for (const hostname of droppedHosts) {
          yield* cloudflareCall((cf) => cf.deleteCname(creds, hostname)).pipe(Effect.ignore);
        }
      }
      yield* rpc("release domains", () =>
        directory.releaseDomains(prepared.success.teamId, droppedHosts),
      ).pipe(Effect.ignore);
    }

    yield* checkRevisionDone(revision.id);
  });

/** `alertMessage` defaults to `message`; pass one without agent output when it could leak. */
export const failRevision = (revision: RevisionRecord, message: string, alertMessage = message) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const servers = yield* Servers;
    store.updateRevision(revision.id, { status: "failed", error: message }, runtime.now());
    for (const op of store.ops(revision.id)) {
      if (op.state !== "pending" && op.state !== "enqueued") continue;
      store.setOp(op.id, { state: "cancelled" });
      if (op.commandId) {
        const commandId = op.commandId;
        yield* rpc("cancel", () => servers.get(op.serverId).cancel(commandId)).pipe(Effect.ignore);
      }
    }
    store.deletePendingApplied(revision.id);
    yield* commitStatus(revision, "failure", message);
    yield* alert(
      `Deploy of ${revision.environment} at ${revision.commitSha.slice(0, 7)} failed: ${alertMessage}`,
    );
  });

/** Records applied state of finished resources and closes the revision when nothing is left. */
export const checkRevisionDone = (revisionId: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const revision = store.revision(revisionId);
    if (!revision || revision.status !== "applying") return;
    const ops = store.ops(revisionId);
    const open = (key: string) =>
      ops.some((o) => o.resourceKey === key && (o.state !== "succeeded" || o.next !== null));
    let backupsChanged = false;
    for (const pending of store.pendingApplied(revisionId)) {
      if (open(pending.resourceKey)) continue;
      store.transaction(() => {
        if (pending.action === "deploy" && pending.record) {
          store.putApplied(pending.record);
        } else {
          store.deleteApplied(
            revision.linkId,
            revision.environment,
            pending.resourceKey,
            pending.action === "remove" && revision.deleteData,
          );
        }
        store.deletePendingApplied(revisionId, pending.resourceKey);
      });
      if (pending.action === "deploy" && pending.record) yield* syncBackups(pending.record);
      backupsChanged = true;
    }
    if (backupsChanged) yield* rescheduleAlarm;
    if (ops.some((o) => o.state !== "succeeded" || o.next !== null)) return;
    store.updateRevision(revisionId, { status: "applied" }, runtime.now());
    yield* commitStatus(revision, "success", "Applied");
  });

// ---------------------------------------------------------------------------
// Command reports
// ---------------------------------------------------------------------------

export const onRevisionCommandFinished = (serverId: ServerId, report: CommandReport) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const servers = yield* Servers;
    let op = store.opByCommand(report.commandId);
    if (!op && report.revisionId && report.groupId) {
      op = store.pendingOp(report.revisionId, report.groupId, report.tag);
      if (op) store.setOp(op.id, { commandId: report.commandId });
    }
    if (!op || op.serverId !== serverId) return false;
    if (op.state === "succeeded" || op.state === "failed" || op.state === "cancelled") return true;
    const revision = store.revision(op.revisionId);
    if (!revision) return true;

    if (report.tag === "deploy") {
      store.setDeploy(revision.linkId, revision.environment, op.resourceKey, {
        commandId: report.commandId,
        commitSha: op.commitSha,
        ok: report.ok,
        at: report.finishedAt,
      });
    }

    if (!report.ok) {
      store.setOp(op.id, { state: "failed" });
      if (report.tag === "build") {
        store.setDeploy(revision.linkId, revision.environment, op.resourceKey, {
          commandId: report.commandId,
          commitSha: op.commitSha,
          ok: false,
          at: report.finishedAt,
        });
      }
      if (revision.status === "applying") {
        const reason = report.error ? `${report.error.code}: ${report.error.message}` : "failed";
        yield* failRevision(
          revision,
          `${report.tag} of ${op.resourceKey} failed (${reason})`,
          `${report.tag} of ${op.resourceKey} failed (${report.error?.code ?? "failed"})`,
        );
      }
      return true;
    }

    store.setOp(op.id, { state: "succeeded" });
    if (op.next !== null && revision.status === "applying") {
      const deploy = JSON.parse(yield* decrypt(op.next, "op", op.id)) as Command;
      const id = runtime.randomId("op");
      store.transaction(() => {
        store.setOp(op.id, { next: null });
        store.insertOp(
          {
            id,
            revisionId: revision.id,
            resourceKey: op.resourceKey,
            serverId: op.serverId,
            tag: "deploy",
            groupId: op.groupId,
            commandId: null,
            state: "pending",
            next: null,
            commitSha: op.commitSha,
          },
          runtime.now(),
        );
      });
      const enqueued = yield* Effect.result(
        rpc(`enqueue deploy for ${op.resourceKey}`, () =>
          servers.get(op.serverId).enqueue({
            command: deploy,
            groupId: op.groupId,
            revisionId: revision.id,
            timeoutSec: TIMEOUTS.deploy,
          }),
        ),
      );
      if (enqueued._tag === "Failure") {
        store.setOp(id, { state: "failed" });
        yield* failRevision(revision, enqueued.failure.message);
        return true;
      }
      const current = store.ops(revision.id).find((o) => o.id === id);
      store.setOp(id, {
        commandId: enqueued.success.commandId,
        ...(current?.state === "pending" ? { state: "enqueued" as const } : {}),
      });
    }
    yield* checkRevisionDone(revision.id);
    return true;
  });
