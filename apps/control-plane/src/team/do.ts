import { DurableObject } from "cloudflare:workers";
import type { AgentEvent } from "@clify/protocol";
import type {
  CommandReport,
  DirectoryRpc,
  Link,
  PullRequestEvent,
  PushEvent,
  RevisionSummary,
  S3StorageInput,
  ServerId,
  ServerRpc,
  ServerSummary,
  TeamRpc,
  TeamSettings,
  TeamStatus,
  UserId,
  VariableInfo,
  VariableScope,
} from "../contracts.ts";
import { type Env, directoryStub, serverStub } from "../env.ts";
import { makeCloudflare } from "../lib/cloudflare.ts";
import { randomId, secretBox } from "../lib/crypto.ts";
import { makeGithub } from "../lib/github.ts";
import type { Storage } from "../lib/sql.ts";
import { onAlarm } from "./backups.ts";
import type { TeamEffect } from "./common.ts";
import { type TeamDb, openTeamDb } from "./db/index.ts";
import { runner } from "./layer.ts";
import { approve, onPullRequest, onPush, reject } from "./plan.ts";
import * as servers from "./servers.ts";
import { randomValue } from "./services.ts";
import * as settings from "./settings.ts";
import * as team from "./team.ts";

/** One per team (name = teamId). Logic lives in the modules next to this file. */
export class TeamDO extends DurableObject<Env> implements TeamRpc {
  private readonly db: TeamDb;
  private readonly run: <A>(effect: TeamEffect<A>) => Promise<A>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = openTeamDb(ctx.storage as unknown as Storage, { now: () => Date.now(), randomId });
    const fetchFn = (input: string, init?: RequestInit) => fetch(input, init);
    const directory = directoryStub(env) as unknown as DirectoryRpc;
    const boxPromise = secretBox(env.MASTER_KEY);
    // Created once per instance so installation tokens stay cached between requests.
    const github = makeGithub({
      fetch: fetchFn,
      credentials: () => directory.githubApp(),
      now: () => Date.now(),
    });
    let run: (<A>(effect: TeamEffect<A>) => Promise<A>) | undefined;
    this.run = async (effect) => {
      run ??= runner({
        context: {
          db: this.db,
          box: await boxPromise,
          setAlarm: (at) => (at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at)),
        },
        runtime: {
          now: () => Date.now(),
          randomId,
          random: randomValue,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          publicUrl: env.PUBLIC_URL,
          releasesUrl: env.RELEASES_URL,
          fetch: fetchFn,
        },
        directory,
        server: (id) => serverStub(env, id) as unknown as ServerRpc,
        github,
        cloudflare: makeCloudflare(fetchFn),
      });
      return run(effect);
    };
  }

  override async alarm(): Promise<void> {
    await this.run(onAlarm);
  }

  init(input: { teamId: string; name: string }): Promise<void> {
    return this.run(team.init(input));
  }
  onPush(event: PushEvent): Promise<void> {
    return this.run(onPush(event));
  }
  onPullRequest(event: PullRequestEvent): Promise<void> {
    return this.run(onPullRequest(event));
  }
  onCommandFinished(serverId: ServerId, report: CommandReport): Promise<void> {
    return this.run(team.onCommandFinished(serverId, report));
  }
  onAgentEvent(serverId: ServerId, event: AgentEvent): Promise<void> {
    return this.run(servers.onAgentEvent(serverId, event));
  }
  onServerOnline(
    serverId: ServerId,
    _info: { hostname: string; agentVersion: string; policyHash: string },
  ): Promise<void> {
    return this.run(servers.onServerOnline(serverId));
  }

  status(): Promise<TeamStatus> {
    return this.run(team.status);
  }
  settings(): Promise<TeamSettings> {
    return this.run(settings.settings);
  }
  listLinks(): Promise<ReadonlyArray<Link>> {
    return this.run(team.listLinks);
  }
  linkRepo(input: {
    repository: string;
    installationId: number;
    path: string;
    defaultServerId: ServerId;
  }): Promise<Link> {
    return this.run(team.linkRepo(input));
  }
  unlinkRepo(linkId: string): Promise<void> {
    return this.run(team.unlinkRepo(linkId));
  }
  replan(linkId: string): Promise<void> {
    return this.run(team.replan(linkId));
  }
  listRevisions(limit: number): Promise<ReadonlyArray<RevisionSummary>> {
    return this.run(team.listRevisions(limit));
  }
  approve(revisionId: string, by: UserId, deleteData: boolean): Promise<void> {
    return this.run(approve(revisionId, by, deleteData));
  }
  reject(revisionId: string, by: UserId): Promise<void> {
    return this.run(reject(revisionId, by));
  }
  listVariables(): Promise<ReadonlyArray<VariableInfo>> {
    return this.run(settings.listVariables);
  }
  setVariable(input: {
    scope: VariableScope;
    linkId?: string;
    environment?: string;
    resourceKey?: string;
    key: string;
    value: string | null;
  }): Promise<void> {
    return this.run(team.setVariable(input));
  }
  listServers(): Promise<ReadonlyArray<ServerSummary>> {
    return this.run(servers.listServers);
  }
  addServer(
    name: string,
  ): Promise<{ serverId: ServerId; installCommand: string; expiresAt: number }> {
    return this.run(servers.addServer(name));
  }
  reenrollServer(serverId: ServerId): Promise<{ installCommand: string; expiresAt: number }> {
    return this.run(servers.reenrollServer(serverId));
  }
  removeServer(serverId: ServerId): Promise<void> {
    return this.run(servers.removeServer(serverId));
  }
  setCloudflare(input: { apiToken: string; accountId: string } | null): Promise<void> {
    return this.run(settings.setCloudflare(input));
  }
  setS3Storage(input: S3StorageInput): Promise<void> {
    return this.run(settings.setS3Storage(input));
  }
  deleteS3Storage(name: string): Promise<void> {
    return this.run(settings.deleteS3Storage(name));
  }
  setAlertWebhook(url: string | null): Promise<void> {
    return this.run(settings.setAlertWebhook(url));
  }
  setBackupPublicKey(agePublicKey: string): Promise<void> {
    return this.run(settings.setBackupPublicKey(agePublicKey));
  }
  commandLog(serverId: ServerId, commandId: string): Promise<ReadonlyArray<string>> {
    return this.run(servers.commandLog(serverId, commandId));
  }
}
