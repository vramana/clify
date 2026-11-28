/**
 * Contracts between the Worker, the three Durable Object classes and the UI.
 *
 * DO stubs are called with Workers RPC, so every argument and return value here
 * must be structured-cloneable (plain objects, arrays, strings, numbers, booleans,
 * null). No class instances, no functions, no Effect values.
 *
 * Ownership:
 *   DirectoryDO  src/directory/   one instance, name "directory"
 *   TeamDO       src/team/        one per team, name = teamId
 *   ServerDO     src/server/      one per server, name = serverId
 */
import type {
  AgentEvent,
  Command,
  CommandTag,
  ErrorCode,
  GroupState,
  Metrics,
  ResultData,
} from "@clify/protocol";

export type TeamId = string;
export type UserId = string;
export type ServerId = string;

export type Role = "owner" | "member";
/** read: view status. write: change settings, links, variables. deploy: approve plans, redeploy. */
export type Scope = "read" | "write" | "deploy";

export type Principal =
  | { readonly kind: "user"; readonly userId: UserId; readonly teamId: TeamId; readonly role: Role }
  | {
      readonly kind: "token";
      readonly tokenId: string;
      readonly teamId: TeamId;
      readonly scopes: ReadonlyArray<Scope>;
    };

// ---------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------

export interface GithubAppCredentials {
  readonly appId: number;
  readonly slug: string;
  readonly privateKeyPem: string;
  readonly webhookSecret: string;
}

export interface DirectoryRpc {
  /** Resolve a session cookie or API token to a principal for one team. */
  authenticate(input: {
    readonly sessionToken?: string;
    readonly apiToken?: string;
    /** Team chosen in the UI. Defaults to the user's first team. */
    readonly teamId?: TeamId;
  }): Promise<Principal | null>;
  teamsOfUser(userId: UserId): Promise<ReadonlyArray<{ teamId: TeamId; name: string; role: Role }>>;

  /** GitHub App installation id -> team that linked it. */
  teamForInstallation(installationId: number): Promise<TeamId | null>;
  linkInstallation(teamId: TeamId, installationId: number): Promise<void>;
  githubApp(): Promise<GithubAppCredentials | null>;

  /** Agent credential -> server. Tokens are stored as SHA-256 hashes only. */
  authenticateAgent(agentToken: string): Promise<{ teamId: TeamId; serverId: ServerId } | null>;
  /** One-time token, valid 1 hour, embedded in the install command. */
  createEnrollment(
    teamId: TeamId,
    serverId: ServerId,
  ): Promise<{ token: string; expiresAt: number }>;
  redeemEnrollment(
    token: string,
    hostname: string,
  ): Promise<{ teamId: TeamId; serverId: ServerId; agentToken: string } | null>;
  /** Invalidates the agent token. The server must enroll again with a new enrollment token. */
  revokeAgent(serverId: ServerId): Promise<void>;

  /** Hostnames are unique across all teams. Returns the ones already taken by another team. */
  claimDomains(teamId: TeamId, hostnames: ReadonlyArray<string>): Promise<{ conflicts: string[] }>;
  releaseDomains(teamId: TeamId, hostnames: ReadonlyArray<string>): Promise<void>;

  // UI and API (callers have already checked the principal's role) -----------
  listMembers(
    teamId: TeamId,
  ): Promise<ReadonlyArray<{ userId: UserId; name: string; role: Role; createdAt: number }>>;
  /** One-time invite link, valid 7 days. Redeemed by registering a passkey at /invite/<token>. */
  createInvite(teamId: TeamId, role: Role): Promise<{ url: string; expiresAt: number }>;
  removeMember(teamId: TeamId, userId: UserId): Promise<void>;

  listApiTokens(teamId: TeamId): Promise<
    ReadonlyArray<{
      id: string;
      name: string;
      scopes: ReadonlyArray<Scope>;
      createdAt: number;
      lastUsedAt?: number;
      expiresAt?: number;
    }>
  >;
  /** The token value is returned once and never stored. */
  createApiToken(input: {
    teamId: TeamId;
    name: string;
    scopes: ReadonlyArray<Scope>;
    expiresInDays: number | null;
  }): Promise<{ id: string; token: string }>;
  revokeApiToken(teamId: TeamId, tokenId: string): Promise<void>;

  githubAppStatus(): Promise<{
    configured: boolean;
    slug?: string;
    appId?: number;
    /** `${PUBLIC_URL}/github/install`, which records a state and redirects to GitHub. */
    installUrl?: string;
  }>;
  listInstallations(
    teamId: TeamId,
  ): Promise<ReadonlyArray<{ installationId: number; account: string }>>;
  /** Replace the private key after generating a new one on GitHub. */
  setGithubPrivateKey(privateKeyPem: string): Promise<void>;
  /** Generates a new webhook secret and updates the App's hook config on GitHub. */
  rotateGithubWebhookSecret(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Team
// ---------------------------------------------------------------------------

/** Parsed from the GitHub `push` webhook by the Worker. */
export interface PushEvent {
  readonly installationId: number;
  /** "owner/name" */
  readonly repository: string;
  /** Branch name without refs/heads/. Tag pushes are dropped by the Worker. */
  readonly branch: string;
  readonly after: string;
  readonly before: string;
  readonly deleted: boolean;
}

export interface PullRequestEvent {
  readonly installationId: number;
  readonly repository: string;
  readonly number: number;
  readonly headSha: string;
  readonly baseBranch: string;
  /** Only same-repository pull requests are forwarded. */
  readonly action: "opened" | "synchronize" | "reopened";
}

export interface Link {
  readonly id: string;
  readonly repository: string;
  readonly installationId: number;
  /** Path of the config file, default "coolify.json". */
  readonly path: string;
  readonly defaultServerId: ServerId;
  readonly createdAt: number;
}

export type RevisionStatus =
  "planning" | "awaiting_approval" | "applying" | "applied" | "failed" | "rejected" | "superseded";

export interface ChangeSummary {
  readonly resourceKey: string;
  readonly action: "create" | "update" | "replace" | "remove" | "rename";
  readonly destructive: boolean;
  /** Field paths that change. Never values. */
  readonly fields: ReadonlyArray<string>;
  /** Previous resource key, for `rename`. */
  readonly from?: string;
}

export interface RevisionSummary {
  readonly id: string;
  readonly linkId: string;
  readonly environment: string;
  readonly commitSha: string;
  readonly status: RevisionStatus;
  readonly changes: ReadonlyArray<ChangeSummary>;
  readonly error?: string;
  readonly createdAt: number;
}

export interface ResourceStatus {
  readonly linkId: string;
  readonly environment: string;
  readonly resourceKey: string;
  readonly type: "application" | "service" | "postgresql" | "redis";
  readonly serverId: ServerId;
  readonly groupId: string;
  readonly domains: ReadonlyArray<string>;
  readonly lastDeploy?: {
    readonly commandId: string;
    readonly commitSha: string;
    readonly ok: boolean;
    readonly finishedAt: number;
  };
  readonly health?: GroupState["state"];
  readonly missingVariables: ReadonlyArray<string>;
  readonly lastBackup?: { readonly ok: boolean; readonly at: number; readonly objectKey?: string };
}

export interface ServerSummary {
  readonly id: ServerId;
  readonly name: string;
  readonly online: boolean;
  readonly lastSeenAt?: number;
  readonly hostname?: string;
  readonly agentVersion?: string;
  readonly metrics?: Metrics;
}

export interface TeamStatus {
  readonly servers: ReadonlyArray<ServerSummary>;
  readonly resources: ReadonlyArray<ResourceStatus>;
  readonly pendingApprovals: number;
  readonly recentRevisions: ReadonlyArray<RevisionSummary>;
}

export type VariableScope = "team" | "environment" | "resource";

export interface VariableInfo {
  readonly scope: VariableScope;
  readonly linkId?: string;
  readonly environment?: string;
  readonly resourceKey?: string;
  readonly key: string;
  readonly isSet: boolean;
  /** True when a coolify.json `required` variable has no value. */
  readonly required: boolean;
}

export interface S3StorageInput {
  readonly name: string;
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly pathStyle: boolean;
}

export interface TeamSettings {
  readonly cloudflare: { readonly configured: boolean; readonly accountId?: string };
  readonly s3Storages: ReadonlyArray<{
    readonly name: string;
    readonly bucket: string;
    readonly endpoint: string;
  }>;
  readonly alertWebhookConfigured: boolean;
  readonly backupPublicKey?: string;
}

/** Report sent by a ServerDO to its TeamDO when a command finishes. */
export interface CommandReport {
  readonly commandId: string;
  readonly tag: CommandTag;
  readonly groupId?: string;
  readonly revisionId?: string;
  readonly ok: boolean;
  readonly error?: { readonly code: ErrorCode; readonly message: string };
  readonly tail: ReadonlyArray<string>;
  readonly data: ResultData;
  readonly startedAt: number;
  readonly finishedAt: number;
}

export interface TeamRpc {
  /** Called once when the team is created by the Directory. */
  init(input: { teamId: TeamId; name: string }): Promise<void>;

  onPush(event: PushEvent): Promise<void>;
  onPullRequest(event: PullRequestEvent): Promise<void>;
  onCommandFinished(serverId: ServerId, report: CommandReport): Promise<void>;
  onAgentEvent(serverId: ServerId, event: AgentEvent): Promise<void>;
  onServerOnline(
    serverId: ServerId,
    info: { hostname: string; agentVersion: string; policyHash: string },
  ): Promise<void>;

  // UI and API ------------------------------------------------------------
  status(): Promise<TeamStatus>;
  settings(): Promise<TeamSettings>;

  listLinks(): Promise<ReadonlyArray<Link>>;
  linkRepo(input: {
    repository: string;
    installationId: number;
    path: string;
    defaultServerId: ServerId;
  }): Promise<Link>;
  unlinkRepo(linkId: string): Promise<void>;
  /** Plan the head of each environment branch again. */
  replan(linkId: string): Promise<void>;

  listRevisions(limit: number): Promise<ReadonlyArray<RevisionSummary>>;
  /** Approve a revision that has destructive changes. `deleteData` removes volumes of removed resources. */
  approve(revisionId: string, by: UserId, deleteData: boolean): Promise<void>;
  reject(revisionId: string, by: UserId): Promise<void>;

  listVariables(): Promise<ReadonlyArray<VariableInfo>>;
  /** Values are write-only. `null` deletes. */
  setVariable(input: {
    scope: VariableScope;
    linkId?: string;
    environment?: string;
    resourceKey?: string;
    key: string;
    value: string | null;
  }): Promise<void>;

  listServers(): Promise<ReadonlyArray<ServerSummary>>;
  /** Creates the server, its Cloudflare tunnel, and returns the one-line install command. */
  addServer(
    name: string,
  ): Promise<{ serverId: ServerId; installCommand: string; expiresAt: number }>;
  /** New enrollment token for an existing server (after revoke, or to rotate the agent token). */
  reenrollServer(serverId: ServerId): Promise<{ installCommand: string; expiresAt: number }>;
  removeServer(serverId: ServerId): Promise<void>;

  setCloudflare(input: { apiToken: string; accountId: string } | null): Promise<void>;
  setS3Storage(input: S3StorageInput): Promise<void>;
  deleteS3Storage(name: string): Promise<void>;
  setAlertWebhook(url: string | null): Promise<void>;
  /** age recipient used to encrypt all backups of this team. */
  setBackupPublicKey(agePublicKey: string): Promise<void>;

  /** Full output of a finished command, fetched from the agent on request. */
  commandLog(serverId: ServerId, commandId: string): Promise<ReadonlyArray<string>>;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface EnqueueRequest {
  readonly command: Command;
  readonly groupId?: string;
  readonly revisionId?: string;
  /** Seconds until the command is abandoned with code `timeout`. */
  readonly timeoutSec: number;
}

export type CommandState = "queued" | "sent" | "running" | "succeeded" | "failed" | "cancelled";

export interface CommandRecord {
  readonly id: string;
  readonly tag: CommandTag;
  readonly groupId?: string;
  readonly revisionId?: string;
  readonly state: CommandState;
  readonly phase?: string;
  readonly error?: { readonly code: ErrorCode; readonly message: string };
  readonly tail: ReadonlyArray<string>;
  /** Result data of logs, health and commandLog commands. */
  readonly data?: ResultData;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
}

export interface ServerStatus {
  readonly serverId: ServerId;
  readonly teamId: TeamId;
  readonly name: string;
  readonly online: boolean;
  readonly lastSeenAt?: number;
  readonly hostname?: string;
  readonly agentVersion?: string;
  readonly policyHash?: string;
  readonly metrics?: Metrics;
  readonly groups: ReadonlyArray<GroupState>;
  readonly queueLength: number;
}

export interface PortRequest {
  readonly container: string;
  readonly containerPort: number;
}

export interface PortAssignment extends PortRequest {
  readonly hostPort: number;
}

export interface ServerRpc {
  init(input: { teamId: TeamId; serverId: ServerId; name: string }): Promise<void>;
  /**
   * Serial queue: build, deploy, stop, remove, backup, restore, cleanup and tunnel run one at a
   * time in order. logs and health skip the queue and run immediately.
   */
  enqueue(request: EnqueueRequest): Promise<{ commandId: string }>;
  cancel(commandId: string): Promise<void>;
  status(): Promise<ServerStatus>;
  command(commandId: string): Promise<CommandRecord | null>;
  listCommands(limit: number): Promise<ReadonlyArray<CommandRecord>>;
  /** Stable host ports (bound to 127.0.0.1) per group and container port, from the policy range. */
  allocatePorts(
    groupId: string,
    requests: ReadonlyArray<PortRequest>,
  ): Promise<ReadonlyArray<PortAssignment>>;
  releasePorts(groupId: string): Promise<void>;
  /** Closes the agent connection and refuses new ones until the next enrollment. */
  revoke(): Promise<void>;
  /** Clears a revoke after the Directory issued a new agent token. Called by /agent/enroll. */
  markEnrolled(): Promise<void>;
  /** Deletes all state. Called when the team removes the server. */
  destroy(): Promise<void>;
}
