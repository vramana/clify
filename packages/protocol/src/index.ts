/**
 * Wire protocol between a Server Durable Object and the agent on that server.
 *
 * JSON text frames over one WebSocket that the agent opens. Every frame carries
 * `v` (protocol version) and `type`. The Rust agent mirrors these types in
 * `agent/src/protocol.rs`; both sides decode every file in `../fixtures`.
 */
import { Schema } from "effect";

export const PROTOCOL_VERSION = 1 as const;

const Version = Schema.Literal(PROTOCOL_VERSION);

/** Lowercase name usable as a podman object name: `[a-z0-9][a-z0-9-]*`, max 63. */
export const Name = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)).pipe(
  Schema.brand("Name"),
);
export type Name = typeof Name.Type;

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));

// ---------------------------------------------------------------------------
// Deploy spec: what the agent turns into Quadlet units
// ---------------------------------------------------------------------------

export const Healthcheck = Schema.Struct({
  /** Compose-style test: ["CMD", ...] or ["CMD-SHELL", "..."]. */
  test: Schema.Array(Schema.String),
  intervalSec: PositiveInt,
  timeoutSec: PositiveInt,
  retries: PositiveInt,
  startPeriodSec: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type Healthcheck = typeof Healthcheck.Type;

export const Mount = Schema.Struct({
  /** Named volume declared in `Group.volumes`. Host paths are never allowed. */
  volume: Name,
  target: Schema.String,
  readOnly: Schema.Boolean,
});
export type Mount = typeof Mount.Type;

export const FileMount = Schema.Struct({
  /** Absolute path inside the container. */
  target: Schema.String,
  /** File content, base64. Directories are created with `isDirectory: true` and no content. */
  contentBase64: Schema.String,
  isDirectory: Schema.Boolean,
  mode: Schema.Int,
});
export type FileMount = typeof FileMount.Type;

export const PortBinding = Schema.Struct({
  containerPort: Port,
  /** Bound to 127.0.0.1 only. cloudflared forwards public traffic to it. */
  hostPort: Port,
});
export type PortBinding = typeof PortBinding.Type;

export const Dependency = Schema.Struct({
  name: Name,
  condition: Schema.Literals(["started", "healthy"]),
});

/** Out-of-memory priority. The agent maps it to oom_score_adj: database lowest, build highest. */
export const OomPriority = Schema.Literals(["database", "app"]);
export type OomPriority = typeof OomPriority.Type;

export const Container = Schema.Struct({
  /** Compose service name or resource role ("app", "db"). Unique within the group. */
  name: Name,
  /** Original Compose service name when it differs from `name` (e.g. `db.primary`). Extra DNS alias on the group network. */
  composeName: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/)),
  ),
  image: Schema.String,
  entrypoint: Schema.optionalKey(Schema.Array(Schema.String)),
  command: Schema.optionalKey(Schema.Array(Schema.String)),
  workingDir: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  /** Plain environment variables. */
  env: Schema.Record(Schema.String, Schema.String),
  /** Secret environment variables. The agent stores them as podman secrets, never in unit files. */
  secretEnv: Schema.Record(Schema.String, Schema.String),
  files: Schema.Array(FileMount),
  mounts: Schema.Array(Mount),
  ports: Schema.Array(PortBinding),
  /** Extra DNS names on the shared environment network, e.g. the resource key. */
  aliases: Schema.Array(Name),
  healthcheck: Schema.optionalKey(Healthcheck),
  dependsOn: Schema.Array(Dependency),
  memoryMaxMb: PositiveInt,
  cpus: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  oomPriority: OomPriority,
  capAdd: Schema.Array(Schema.String),
  readOnlyRootfs: Schema.Boolean,
  restart: Schema.Literals(["always", "on-failure", "no"]),
  /** Coolify `exclude_from_hc`: ignored when computing group health. */
  excludeFromHealth: Schema.Boolean,
});
export type Container = typeof Container.Type;

export const Volume = Schema.Struct({ name: Name });
export type Volume = typeof Volume.Type;

/**
 * One deployable unit set: an application, a template service or a database.
 * Containers share a private group network; `envNetwork` is shared by all groups
 * of one project environment on the same server, so apps reach databases by alias.
 */
export const Group = Schema.Struct({
  id: Name,
  kind: Schema.Literals(["app", "service", "database"]),
  /** Plan revision that produced this spec. */
  revision: Schema.String,
  envNetwork: Name,
  containers: Schema.NonEmptyArray(Container),
  volumes: Schema.Array(Volume),
});
export type Group = typeof Group.Type;

// ---------------------------------------------------------------------------
// Commands (Server DO -> agent)
// ---------------------------------------------------------------------------

export const S3Target = Schema.Struct({
  endpoint: Schema.String,
  region: Schema.String,
  bucket: Schema.String,
  accessKeyId: Schema.String,
  secretAccessKey: Schema.String,
  pathStyle: Schema.Boolean,
});
export type S3Target = typeof S3Target.Type;

export const DatabaseEngine = Schema.Literals(["postgresql", "redis"]);
export type DatabaseEngine = typeof DatabaseEngine.Type;

export const BuildCommand = Schema.TaggedStruct("build", {
  groupId: Name,
  /** GitHub tarball URL for the commit and a short-lived read-only token. */
  source: Schema.Struct({
    tarballUrl: Schema.String,
    token: Schema.String,
    commitSha: Schema.String,
  }),
  dockerfile: Schema.String,
  context: Schema.String,
  buildArgs: Schema.Record(Schema.String, Schema.String),
  /** Local tag, e.g. `localhost/clify/api:3f2c1a9`. */
  imageTag: Schema.String,
  timeoutSec: PositiveInt,
});

export const DeployCommand = Schema.TaggedStruct("deploy", { group: Group });

export const StopCommand = Schema.TaggedStruct("stop", { groupId: Name });

export const RemoveCommand = Schema.TaggedStruct("remove", {
  groupId: Name,
  deleteVolumes: Schema.Boolean,
});

export const LogsCommand = Schema.TaggedStruct("logs", {
  groupId: Name,
  container: Schema.optionalKey(Name),
  tail: PositiveInt,
  sinceSec: Schema.optionalKey(PositiveInt),
});

export const HealthCommand = Schema.TaggedStruct("health", { groupId: Name });

export const BackupCommand = Schema.TaggedStruct("backup", {
  groupId: Name,
  container: Name,
  engine: DatabaseEngine,
  database: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  destination: S3Target,
  objectKey: Schema.String,
  /** age X25519 recipient (`age1...`). Dumps are encrypted before upload. */
  agePublicKey: Schema.String,
});

export const RestoreCommand = Schema.TaggedStruct("restore", {
  groupId: Name,
  container: Name,
  engine: DatabaseEngine,
  database: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  /** Read credentials supplied by the user at restore time. */
  source: S3Target,
  objectKey: Schema.String,
  /** age identity (`AGE-SECRET-KEY-1...`) supplied by the user at restore time. Never stored. */
  ageIdentity: Schema.String,
});

export const CleanupCommand = Schema.TaggedStruct("cleanup", {
  /** Images kept per group, newest first. At least 2 so rollback stays local. */
  keepImagesPerGroup: PositiveInt,
});

/** Tail of the full log the agent kept for an earlier command (`<log_dir>/<id>.log`). */
export const CommandLogCommand = Schema.TaggedStruct("commandLog", {
  commandId: Schema.String,
  tail: PositiveInt,
});

export const TunnelCommand = Schema.TaggedStruct("tunnel", {
  /** cloudflared connector token for this server's tunnel. */
  token: Schema.String,
});

export const Command = Schema.Union([
  BuildCommand,
  DeployCommand,
  StopCommand,
  RemoveCommand,
  LogsCommand,
  HealthCommand,
  BackupCommand,
  RestoreCommand,
  CleanupCommand,
  CommandLogCommand,
  TunnelCommand,
]);
export type Command = typeof Command.Type;
export type CommandTag = Command["_tag"];

// ---------------------------------------------------------------------------
// Frames: Server DO -> agent
// ---------------------------------------------------------------------------

export const Welcome = Schema.Struct({
  v: Version,
  type: Schema.Literal("welcome"),
  serverId: Schema.String,
  heartbeatSec: PositiveInt,
});

export const CommandFrame = Schema.Struct({
  v: Version,
  type: Schema.Literal("command"),
  id: Schema.String,
  /** Epoch milliseconds after which the agent abandons the command with code `timeout`. */
  deadlineMs: Schema.Int,
  command: Command,
});
export type CommandFrame = typeof CommandFrame.Type;

export const Cancel = Schema.Struct({
  v: Version,
  type: Schema.Literal("cancel"),
  id: Schema.String,
});

export const ServerFrame = Schema.Union([Welcome, CommandFrame, Cancel]);
export type ServerFrame = typeof ServerFrame.Type;

// ---------------------------------------------------------------------------
// Frames: agent -> Server DO
// ---------------------------------------------------------------------------

export const Hello = Schema.Struct({
  v: Version,
  type: Schema.Literal("hello"),
  agentVersion: Schema.String,
  hostname: Schema.String,
  os: Schema.String,
  kernel: Schema.String,
  podmanVersion: Schema.String,
  /** sha256 of /etc/clify/policy.toml, so the control plane can show which policy is active. */
  policyHash: Schema.String,
  /** Ids of commands the agent was still running when the previous connection dropped. */
  running: Schema.Array(Schema.String),
});
export type Hello = typeof Hello.Type;

export const Metrics = Schema.Struct({
  cpuPercent: Schema.Finite,
  load1: Schema.Finite,
  memTotalMb: Schema.Int,
  memAvailableMb: Schema.Int,
  diskTotalMb: Schema.Int,
  diskFreeMb: Schema.Int,
});
export type Metrics = typeof Metrics.Type;

export const ContainerState = Schema.Struct({
  name: Schema.String,
  state: Schema.Literals(["running", "starting", "exited", "failed", "missing"]),
  health: Schema.Literals(["healthy", "unhealthy", "starting", "none"]),
});

export const GroupState = Schema.Struct({
  id: Schema.String,
  revision: Schema.String,
  state: Schema.Literals(["running", "degraded", "stopped", "failed"]),
  containers: Schema.Array(ContainerState),
});
export type GroupState = typeof GroupState.Type;

export const Heartbeat = Schema.Struct({
  v: Version,
  type: Schema.Literal("heartbeat"),
  ts: Schema.Int,
  metrics: Metrics,
  groups: Schema.Array(GroupState),
});
export type Heartbeat = typeof Heartbeat.Type;

/** Batched progress. The agent sends at most one per second per command. */
export const Progress = Schema.Struct({
  v: Version,
  type: Schema.Literal("progress"),
  id: Schema.String,
  phase: Schema.String,
});

export const ErrorCode = Schema.Literals([
  "policy_denied",
  "insufficient_memory",
  "timeout",
  "cancelled",
  "invalid",
  "failed",
]);
export type ErrorCode = typeof ErrorCode.Type;

export const ResultData = Schema.Union([
  Schema.TaggedStruct("build", { image: Schema.String, imageId: Schema.String }),
  Schema.TaggedStruct("backup", {
    objectKey: Schema.String,
    sizeBytes: Schema.Int,
    sha256: Schema.String,
  }),
  Schema.TaggedStruct("logs", { lines: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("health", { group: GroupState }),
  Schema.TaggedStruct("none", {}),
]);
export type ResultData = typeof ResultData.Type;

export const Result = Schema.Struct({
  v: Version,
  type: Schema.Literal("result"),
  id: Schema.String,
  ok: Schema.Boolean,
  error: Schema.optionalKey(Schema.Struct({ code: ErrorCode, message: Schema.String })),
  /** Last lines of output (at most 200). The full log stays on the server. */
  tail: Schema.Array(Schema.String),
  data: ResultData,
});
export type Result = typeof Result.Type;

export const AgentEvent = Schema.Struct({
  v: Version,
  type: Schema.Literal("event"),
  kind: Schema.Literals(["oom_kill", "unit_failed", "disk_low", "policy_violation"]),
  groupId: Schema.optionalKey(Schema.String),
  detail: Schema.String,
});
export type AgentEvent = typeof AgentEvent.Type;

export const AgentFrame = Schema.Union([Hello, Heartbeat, Progress, Result, AgentEvent]);
export type AgentFrame = typeof AgentFrame.Type;

const AgentFrameJson = Schema.fromJsonString(AgentFrame);
const ServerFrameJson = Schema.fromJsonString(ServerFrame);

/** Decode one WebSocket text frame. Returns a `Result` so hot paths avoid running an Effect. */
export const decodeAgentFrame = Schema.decodeUnknownResult(AgentFrameJson);
export const decodeServerFrame = Schema.decodeUnknownResult(ServerFrameJson);
export const encodeServerFrame = Schema.encodeSync(ServerFrameJson);
export const encodeAgentFrame = Schema.encodeSync(AgentFrameJson);

// ---------------------------------------------------------------------------
// Enrollment (HTTP, before the WebSocket exists)
// ---------------------------------------------------------------------------

/** POST /agent/enroll */
export const EnrollRequest = Schema.Struct({
  enrollmentToken: Schema.String,
  hostname: Schema.String,
});
export const EnrollResponse = Schema.Struct({
  serverId: Schema.String,
  /** Long-lived agent credential. Sent as `Authorization: Bearer` on GET /agent/connect. */
  agentToken: Schema.String,
});

/** Agent-side limits fixed at install in /etc/clify/policy.toml. Mirrored for display only. */
export const Policy = Schema.Struct({
  version: Schema.Literal(1),
  allowedRegistries: Schema.Array(Schema.String),
  allowedCapAdd: Schema.Array(Schema.String),
  maxContainerMemoryMb: PositiveInt,
  buildMemoryMaxMb: PositiveInt,
  hostPortRange: Schema.Tuple([Port, Port]),
});
