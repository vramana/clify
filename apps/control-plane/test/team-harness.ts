/** Fakes for TeamDO tests: GitHub, Cloudflare, Directory, ServerDOs, config and templates. */
import type {
  AppliedResource,
  ApplicationResource,
  ConfigFile,
  DatabaseResource,
  ResolvedEnvironment,
  Resource,
  ResolvedVariables,
} from "@clify/config";
import { ConfigError, ConfigIssue } from "@clify/config";
import type { Command, Container, Group, Name } from "@clify/protocol";
import { TemplateError, type TemplateEntry } from "@clify/templates";
import { Effect } from "effect";
import type {
  CommandRecord,
  CommandReport,
  EnqueueRequest,
  PortAssignment,
  PortRequest,
  ServerStatus,
} from "../src/contracts.ts";
import type { CloudflareApi, CloudflareCredentials, IngressRoute } from "../src/lib/cloudflare.ts";
import { secretBox } from "../src/lib/crypto.ts";
import type { CommitStatus, GithubApi } from "../src/lib/github.ts";
import type { TeamEffect } from "../src/team/common.ts";
import { runner } from "../src/team/layer.ts";
import type { ConfigApi, DirectoryApi, ServerApi, TemplatesApi } from "../src/team/services.ts";
import { type TeamDb, openTeamDb } from "../src/team/db/index.ts";
import { memoryStorage } from "./sqlite.ts";

// ---------------------------------------------------------------------------
// config fake: the file is JSON of the parsed model; plans diff by JSON
// ---------------------------------------------------------------------------

const stable = (value: unknown): string => JSON.stringify(value);

export const fakeConfig: ConfigApi = {
  parseConfig: (text) =>
    Effect.try({
      try: () => JSON.parse(text) as ConfigFile,
      catch: () =>
        new ConfigError({ issues: [new ConfigIssue({ path: "", message: "invalid JSON" })] }),
    }),
  resolveEnvironment: (file, branch, defaultBranch) => {
    const envs = Object.entries(file.environments);
    if (envs.length === 0) {
      return Effect.succeed(
        branch === defaultBranch
          ? { name: "production", branch, resources: file.resources, moved: file.moved }
          : null,
      );
    }
    const found = envs.find(([, e]) => e.branch === branch);
    return Effect.succeed(
      found ? { name: found[0], branch, resources: file.resources, moved: file.moved } : null,
    );
  },
  fingerprint: (r) => stable(r),
  planEnvironment: (applied: ReadonlyArray<AppliedResource>, next: ResolvedEnvironment) => {
    const changes = [];
    const byKey = new Map(applied.map((a) => [a.key, a]));
    for (const [key, resource] of Object.entries(next.resources)) {
      const prev = byKey.get(key);
      if (!prev)
        changes.push({
          resourceKey: key,
          action: "create" as const,
          destructive: false,
          fields: [],
        });
      else if (prev.fingerprint !== stable(resource)) {
        const replace = prev.type !== resource.type;
        changes.push({
          resourceKey: key,
          action: replace ? ("replace" as const) : ("update" as const),
          destructive: replace,
          fields: Object.keys(resource).filter(
            (k) =>
              stable((resource as unknown as Record<string, unknown>)[k]) !==
              stable((prev.spec as unknown as Record<string, unknown>)[k]),
          ),
        });
      }
    }
    for (const a of applied) {
      if (!next.resources[a.key]) {
        changes.push({
          resourceKey: a.key,
          action: "remove" as const,
          destructive: true,
          fields: [],
        });
      }
    }
    return { changes, destructive: changes.some((c) => c.destructive) };
  },
  resolveVariables: (env, ctx): ResolvedVariables => {
    const out = {
      env: {} as Record<string, string>,
      secretEnv: {} as Record<string, string>,
      buildArgs: {} as Record<string, string>,
      generated: {} as Record<string, string>,
      missing: [] as string[],
    };
    for (const [key, spec] of Object.entries(env)) {
      let value: string | undefined;
      if (spec.kind === "value") {
        out.env[key] = spec.value;
        value = spec.value;
      } else if (spec.kind === "required") {
        value = ctx.stored(key);
        if (value === undefined) out.missing.push(key);
        else out.secretEnv[key] = value;
      } else if (spec.kind === "generate") {
        value = ctx.stored(key);
        if (value === undefined) {
          value = ctx.generate(spec.generate, spec.length);
          out.generated[key] = value;
        }
        out.secretEnv[key] = value;
      } else {
        const [scope, a, b] = spec.ref.split(".");
        if (scope === "resource" && a && b) {
          value = ctx.resourceRef(a, b as "internal_url" | "host" | "port");
        } else if ((scope === "team" || scope === "environment") && a) {
          value = ctx.shared(scope, a);
        }
        if (value === undefined) out.missing.push(key);
        else out.secretEnv[key] = value;
      }
      if (spec.buildtime && value !== undefined) out.buildArgs[key] = value;
    }
    return out;
  },
  lowerApplication: (resource, context) =>
    Effect.succeed({
      id: context.groupId,
      kind: "app",
      revision: context.revision,
      envNetwork: context.envNetwork,
      containers: [
        container("app", context.image, {
          env: { ...context.variables.env },
          secretEnv: { ...context.variables.secretEnv },
          ports: resource.exposes.map((p) => ({ containerPort: p, hostPort: context.hostPort(p) })),
          memoryMaxMb: resource.limits.memoryMb,
        }),
      ],
      volumes: [],
    } as Group),
  lowerDatabase: (resource, context) =>
    Effect.succeed({
      group: {
        id: context.groupId,
        kind: "database",
        revision: context.revision,
        envNetwork: context.envNetwork,
        containers: [
          container("db", resource.image ?? `docker.io/library/${resource.type}`, {
            secretEnv: { PASSWORD: context.password },
            memoryMaxMb: resource.limits.memoryMb,
          }),
        ],
        volumes: [],
      } as Group,
      connection: {
        host: resource.key,
        port: resource.type === "postgresql" ? 5432 : 6379,
        internalUrl: `${resource.type}://u:${context.password}@${resource.key}`,
      },
    }),
};

const container = (name: string, image: string, extra: Partial<Container>): Container => ({
  name: name as Name,
  image,
  env: {},
  secretEnv: {},
  files: [],
  mounts: [],
  ports: [],
  aliases: [],
  dependsOn: [],
  memoryMaxMb: 256,
  oomPriority: "app",
  capAdd: [],
  readOnlyRootfs: false,
  restart: "always",
  excludeFromHealth: false,
  ...extra,
});

// ---------------------------------------------------------------------------
// templates fake: "compose" is JSON { services: { name: { image, port? } } }
// ---------------------------------------------------------------------------

export const fakeTemplates: TemplatesApi = {
  parseCatalog: (json) =>
    Effect.succeed(
      new Map(
        Object.entries(json as Record<string, { compose: string; port?: string }>).map(
          ([slug, e]): [string, TemplateEntry] => [
            slug,
            {
              slug,
              compose: atob(e.compose),
              ...(e.port ? { port: Number(e.port) } : {}),
              tags: [],
            },
          ],
        ),
      ),
    ),
  analyzeCompose: (yaml, defaultPort) =>
    Effect.try({
      try: () => {
        const parsed = JSON.parse(yaml) as {
          services: Record<string, { image: string; port?: number; socket?: boolean }>;
          required?: string[];
        };
        return {
          services: Object.entries(parsed.services).map(([name, s]) => ({
            name,
            image: s.image,
            httpPorts: s.port ? [s.port] : defaultPort ? [defaultPort] : [],
          })),
          unsupported: Object.entries(parsed.services)
            .filter(([, s]) => s.socket)
            .map(([n]) => `${n} mounts the container socket`),
          warnings: [],
          required: parsed.required ?? [],
        };
      },
      catch: () => new TemplateError({ message: "invalid compose" }),
    }),
  compileService: (input) =>
    Effect.gen(function* () {
      const parsed = JSON.parse(input.compose) as {
        services: Record<string, { image: string; port?: number }>;
      };
      const generated: Record<string, string> = {};
      const password = input.stored.SERVICE_PASSWORD_APP ?? input.generate("password", 16);
      if (input.stored.SERVICE_PASSWORD_APP === undefined)
        generated.SERVICE_PASSWORD_APP = password;
      const routes = [];
      for (const [service, hostnames] of Object.entries(input.domains)) {
        const port = parsed.services[service]?.port ?? input.defaultPort;
        if (!port) return yield* new TemplateError({ message: "no port", subject: service });
        for (const url of hostnames) {
          const parsedUrl = new URL(url);
          routes.push({
            hostname: parsedUrl.hostname,
            service,
            containerPort: port,
            hostPort: input.hostPort(service, port),
            ...(parsedUrl.pathname === "/" ? {} : { path: parsedUrl.pathname }),
          });
        }
      }
      const containers = Object.entries(parsed.services).map(([name, s]) =>
        container(name, s.image, {
          secretEnv: {
            SERVICE_PASSWORD_APP: password,
            ...input.secretEnv["*"],
            ...input.secretEnv[name],
          },
          env: { ...input.env["*"], ...input.env[name] },
          memoryMaxMb: input.memory.perService[name] ?? input.memory.defaultMb,
        }),
      );
      return {
        group: {
          id: input.groupId,
          kind: "service",
          revision: input.revision,
          envNetwork: input.envNetwork,
          containers: containers as unknown as Group["containers"],
          volumes: [],
        } as Group,
        generated,
        routes,
      };
    }),
};

// ---------------------------------------------------------------------------
// GitHub, Cloudflare, Directory and Server fakes
// ---------------------------------------------------------------------------

export class FakeGithub implements GithubApi {
  files = new Map<string, string>();
  heads = new Map<string, string>();
  defaultBranches = new Map<string, string>();
  statuses: Array<{ repository: string; sha: string } & CommitStatus> = [];
  comments = new Map<string, string>();
  tokenRequests: Array<{
    installationId: number;
    repositories?: ReadonlyArray<string>;
    permissions?: Readonly<Record<string, string>>;
  }> = [];

  putFile(repository: string, sha: string, path: string, content: unknown) {
    this.files.set(
      `${repository}@${sha}:${path}`,
      typeof content === "string" ? content : JSON.stringify(content),
    );
  }

  installationToken: GithubApi["installationToken"] = (installationId, request) => {
    this.tokenRequests.push({ installationId, ...request });
    return Effect.succeed({ token: `ghs_${installationId}`, expiresAt: Date.now() + 3600_000 });
  };
  fileAt: GithubApi["fileAt"] = (_i, repository, path, ref) =>
    Effect.succeed(this.files.get(`${repository}@${ref}:${path}`) ?? null);
  defaultBranch: GithubApi["defaultBranch"] = (_i, repository) =>
    Effect.succeed(this.defaultBranches.get(repository) ?? "main");
  branchHead: GithubApi["branchHead"] = (_i, repository, branch) =>
    Effect.succeed(this.heads.get(`${repository}#${branch}`) ?? null);
  setCommitStatus: GithubApi["setCommitStatus"] = (_i, repository, sha, status) => {
    this.statuses.push({ repository, sha, ...status });
    return Effect.void;
  };
  upsertPullRequestComment: GithubApi["upsertPullRequestComment"] = (
    _i,
    repository,
    number,
    marker,
    body,
  ) => {
    this.comments.set(`${repository}#${number}:${marker}`, body);
    return Effect.void;
  };
  lastStatus(sha: string) {
    return this.statuses.filter((s) => s.sha === sha).at(-1);
  }
}

export class FakeCloudflare implements CloudflareApi {
  tunnels: string[] = [];
  deletedTunnels: string[] = [];
  ingress = new Map<string, ReadonlyArray<IngressRoute>>();
  cnames = new Map<string, string>();
  ingressCalls = 0;
  failIngress = false;

  createTunnel = (_c: CloudflareCredentials, name: string) => {
    const id = `tun-${this.tunnels.length + 1}`;
    this.tunnels.push(name);
    return Effect.succeed({ id });
  };
  deleteTunnel = (_c: CloudflareCredentials, id: string) => {
    this.deletedTunnels.push(id);
    return Effect.void;
  };
  tunnelToken = (_c: CloudflareCredentials, id: string) => Effect.succeed(`token-${id}`);
  putIngress: CloudflareApi["putIngress"] = (_c, tunnelId, routes) => {
    this.ingressCalls++;
    if (this.failIngress) {
      return Effect.fail({ _tag: "CloudflareError", message: "ingress failed" } as never);
    }
    this.ingress.set(tunnelId, routes);
    return Effect.void;
  };
  upsertTunnelCname: CloudflareApi["upsertTunnelCname"] = (_c, hostname, tunnelId) => {
    this.cnames.set(hostname, `${tunnelId}.cfargotunnel.com`);
    return Effect.void;
  };
  deleteCname: CloudflareApi["deleteCname"] = (_c, hostname) => {
    this.cnames.delete(hostname);
    return Effect.void;
  };
}

export class FakeDirectory implements DirectoryApi {
  claims = new Map<string, string>();
  revoked: string[] = [];
  installations = new Map<number, string>();
  enrollments = 0;
  githubApp = async () => null;
  teamForInstallation = async (id: number) => this.installations.get(id) ?? null;
  createEnrollment = async (_t: string, serverId: string) => ({
    token: `enroll-${serverId}-${++this.enrollments}`,
    expiresAt: 1_000_000,
  });
  revokeAgent = async (serverId: string) => {
    this.revoked.push(serverId);
  };
  claimDomains = async (teamId: string, hostnames: ReadonlyArray<string>) => {
    const conflicts = hostnames.filter((h) => {
      const owner = this.claims.get(h);
      return owner !== undefined && owner !== teamId;
    });
    for (const h of hostnames) if (!conflicts.includes(h)) this.claims.set(h, teamId);
    return { conflicts };
  };
  releaseDomains = async (teamId: string, hostnames: ReadonlyArray<string>) => {
    for (const h of hostnames) if (this.claims.get(h) === teamId) this.claims.delete(h);
  };
}

export class FakeServer implements ServerApi {
  queue: Array<EnqueueRequest & { commandId: string }> = [];
  cancelled: string[] = [];
  ports = new Map<string, PortAssignment[]>();
  released: string[] = [];
  records = new Map<string, CommandRecord>();
  destroyed = false;
  initialized = false;
  online = true;
  private next = 0;
  private nextPort = 20000;

  constructor(readonly id: string) {}

  init = async () => {
    this.initialized = true;
  };
  enqueue = async (request: EnqueueRequest) => {
    const commandId = `${this.id}-cmd-${++this.next}`;
    this.queue.push({ ...request, commandId });
    return { commandId };
  };
  cancel = async (id: string) => {
    this.cancelled.push(id);
  };
  status = async (): Promise<ServerStatus> => ({
    serverId: this.id,
    teamId: "t_1",
    name: this.id,
    online: this.online,
    groups: [],
    queueLength: this.queue.length,
    hostname: `${this.id}.local`,
  });
  command = async (id: string) => this.records.get(id) ?? null;
  allocatePorts = async (groupId: string, requests: ReadonlyArray<PortRequest>) => {
    const existing = this.ports.get(groupId) ?? [];
    const out = requests.map(
      (r) =>
        existing.find(
          (e) => e.container === r.container && e.containerPort === r.containerPort,
        ) ?? {
          ...r,
          hostPort: this.nextPort++,
        },
    );
    this.ports.set(groupId, out);
    return out;
  };
  releasePorts = async (groupId: string) => {
    this.released.push(groupId);
    this.ports.delete(groupId);
  };
  revoke = async () => {};
  destroy = async () => {
    this.destroyed = true;
  };

  byTag(tag: Command["_tag"]) {
    return this.queue.filter((q) => q.command._tag === tag);
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export const MASTER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(3)));

export const makeHarness = async (options: { templates?: TemplatesApi } = {}) => {
  const clock = { now: Date.UTC(2026, 10, 28, 12, 0, 0) };
  let ids = 0;
  const randomId = (prefix: string) => `${prefix}_${String(++ids).padStart(20, "0")}`;
  const storage = memoryStorage();
  const db: TeamDb = openTeamDb(storage, { now: () => clock.now, randomId });
  const box = await secretBox(MASTER_KEY);
  const github = new FakeGithub();
  const cloudflare = new FakeCloudflare();
  const directory = new FakeDirectory();
  const servers = new Map<string, FakeServer>();
  const alarms: Array<number | null> = [];
  const alerts: string[] = [];
  const fetched: string[] = [];
  let catalog: unknown = null;

  const server = (id: string) => {
    let s = servers.get(id);
    if (!s) {
      s = new FakeServer(id);
      servers.set(id, s);
    }
    return s;
  };

  const fetchFn = async (url: string, init?: RequestInit) => {
    fetched.push(url);
    if (url.includes("service-templates")) {
      if (catalog === null) return new Response("down", { status: 503 });
      return Response.json(catalog);
    }
    alerts.push(JSON.parse(String(init?.body)).content);
    return new Response("ok");
  };

  const run = runner({
    context: {
      db,
      box,
      setAlarm: async (at) => {
        alarms.push(at);
      },
    },
    runtime: {
      now: () => clock.now,
      randomId,
      random: (kind, length) => `${kind}-${length}-${++ids}`,
      sleep: async () => {},
      publicUrl: "https://clify.test",
      releasesUrl: "https://releases.test",
      fetch: fetchFn,
    },
    directory,
    server,
    github,
    cloudflare,
    config: fakeConfig,
    templates: options.templates ?? fakeTemplates,
  });

  return {
    storage,
    db,
    github,
    cloudflare,
    directory,
    servers,
    server,
    alarms,
    alerts,
    fetched,
    clock,
    setCatalog: (c: unknown) => {
      catalog = c;
    },
    run: <A>(effect: TeamEffect<A>) => run(effect),
  };
};

export type Harness = Awaited<ReturnType<typeof makeHarness>>;

/** Report for an enqueued command, as the ServerDO would send it. */
export const report = (
  queued: EnqueueRequest & { commandId: string },
  ok: boolean,
  extra: Partial<CommandReport> = {},
): CommandReport => ({
  commandId: queued.commandId,
  tag: queued.command._tag,
  ...(queued.groupId === undefined ? {} : { groupId: queued.groupId }),
  ...(queued.revisionId === undefined ? {} : { revisionId: queued.revisionId }),
  ok,
  ...(ok ? {} : { error: { code: "failed" as const, message: "exit 1" } }),
  tail: [],
  data:
    queued.command._tag === "build"
      ? { _tag: "build", image: queued.command.imageTag, imageId: "sha256:1" }
      : { _tag: "none" },
  startedAt: 0,
  finishedAt: 1,
  ...extra,
});

// Resource builders ----------------------------------------------------------

const noEnv = {};

export const app = (
  key: string,
  extra: Partial<ApplicationResource> = {},
): ApplicationResource => ({
  type: "application",
  key,
  source: {},
  build: { pack: "dockerfile", dockerfile: "Dockerfile", context: "." },
  domains: [],
  exposes: [3000],
  env: noEnv,
  limits: { memoryMb: 256 },
  storages: [],
  files: [],
  restart: "always",
  ...extra,
});

export const postgres = (key: string, extra: Partial<DatabaseResource> = {}): DatabaseResource => ({
  type: "postgresql",
  key,
  credentials: { user: "app", database: "app" },
  backups: [],
  env: noEnv,
  limits: { memoryMb: 512 },
  storages: [],
  initScripts: [],
  ...extra,
});

export const configFile = (
  resources: Record<string, Resource>,
  environments: ConfigFile["environments"] = {},
): ConfigFile => ({ version: 1, resources, environments, moved: [] });
