/** TeamRpc as Effect programs. `do.ts` runs them with the live layers. */
import { Effect } from "effect";
import type {
  CommandReport,
  Link,
  ResourceStatus,
  RevisionSummary,
  ServerId,
  TeamStatus,
} from "../contracts.ts";
import { normalizeRepository } from "../lib/github.ts";
import { onRevisionCommandFinished } from "./apply.ts";
import { onBackupFinished } from "./backups.ts";
import { KV, type TeamEffect, jsonOr } from "./common.ts";
import { replan } from "./plan.ts";
import { serverStatuses, toSummary } from "./servers.ts";
import { Directory, Runtime, TeamContext, rpc, teamError } from "./services.ts";
import { recheckHeld } from "./plan.ts";
import { type VariableInput, writeVariable } from "./settings.ts";
import { toRevisionSummary } from "./store.ts";

export const init = (input: { teamId: string; name: string }): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const existing = store.get(KV.teamId);
    if (existing !== undefined && existing !== input.teamId) {
      return yield* teamError("team already initialized with another id");
    }
    store.set(KV.teamId, input.teamId);
    store.set(KV.name, input.name);
  });

export const listLinks = Effect.map(TeamContext, ({ store }): ReadonlyArray<Link> => store.links());

export const linkRepo = (input: {
  repository: string;
  installationId: number;
  path: string;
  defaultServerId: ServerId;
}): TeamEffect<Link> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const directory = yield* Directory;
    const repository = normalizeRepository(input.repository);
    if (!/^[a-z0-9-]+\/[a-z0-9._-]+$/.test(repository)) {
      return yield* teamError("repository must be owner/name");
    }
    const path = input.path.trim().replace(/^\/+/, "") || "coolify.json";
    if (path.split("/").some((p) => p === ".." || p === "")) {
      return yield* teamError("invalid config file path");
    }
    if (!store.server(input.defaultServerId)) return yield* teamError("unknown server");
    const owner = yield* rpc("installation lookup", () =>
      directory.teamForInstallation(input.installationId),
    );
    if (owner !== store.get(KV.teamId)) {
      return yield* teamError("this GitHub App installation is not linked to the team");
    }
    if (store.links().some((l) => l.repository === repository && l.path === path)) {
      return yield* teamError(`${repository}:${path} is already linked`);
    }
    const link: Link = {
      id: runtime.randomId("lnk"),
      repository,
      installationId: input.installationId,
      path,
      defaultServerId: input.defaultServerId,
      createdAt: runtime.now(),
    };
    store.insertLink(link);
    return link;
  });

export const unlinkRepo = (linkId: string): TeamEffect<void> =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    if (!store.link(linkId)) return yield* teamError("unknown link");
    const applied = store.applied(linkId);
    if (applied.length > 0) {
      return yield* teamError(
        `the link still manages ${applied.length} running resource(s); remove them from the config file and push first`,
      );
    }
    if (store.revisionsWithStatus("applying").some((r) => r.linkId === linkId)) {
      return yield* teamError("a revision of this link is being applied");
    }
    store.transaction(() => store.deleteLink(linkId));
  });

export { replan };

export const listRevisions = (limit: number) =>
  Effect.map(TeamContext, ({ store }): ReadonlyArray<RevisionSummary> =>
    store.revisions(Math.max(1, Math.min(200, Math.floor(limit)))).map(toRevisionSummary),
  );

export const setVariable = (input: VariableInput): TeamEffect<void> =>
  Effect.gen(function* () {
    yield* writeVariable(input);
    yield* recheckHeld;
  });

export const onCommandFinished = (serverId: ServerId, report: CommandReport): TeamEffect<void> =>
  Effect.gen(function* () {
    if (report.tag === "backup") return yield* onBackupFinished(report);
    yield* onRevisionCommandFinished(serverId, report);
  });

export const status: TeamEffect<TeamStatus> = Effect.gen(function* () {
  const { store } = yield* TeamContext;
  const servers = yield* serverStatuses;
  const groups = new Map(
    servers.flatMap((s) => (s.status?.groups ?? []).map((g) => [`${s.id}\u0000${g.id}`, g])),
  );
  const domains = store.domains();
  const resources: ResourceStatus[] = store.applied().map((r) => {
    const state = store.resourceState(r.linkId, r.environment, r.resource.key);
    const group = groups.get(`${r.serverId}\u0000${r.groupId}`);
    const deployCommand =
      typeof state?.deploy_command_id === "string" ? state.deploy_command_id : undefined;
    const backupAt = typeof state?.backup_at === "number" ? state.backup_at : undefined;
    const backupKey = typeof state?.backup_key === "string" ? state.backup_key : undefined;
    return {
      linkId: r.linkId,
      environment: r.environment,
      resourceKey: r.resource.key,
      type: r.resource.type,
      serverId: r.serverId,
      groupId: r.groupId,
      domains: domains
        .filter(
          (d) =>
            d.linkId === r.linkId &&
            d.environment === r.environment &&
            d.resourceKey === r.resource.key,
        )
        .map((d) => d.hostname)
        .filter((h, i, all) => all.indexOf(h) === i),
      ...(deployCommand === undefined
        ? {}
        : {
            lastDeploy: {
              commandId: deployCommand,
              commitSha: String(state?.deploy_commit ?? ""),
              ok: state?.deploy_ok === 1,
              finishedAt: Number(state?.deploy_at ?? 0),
            },
          }),
      ...(group === undefined ? {} : { health: group.state }),
      missingVariables: jsonOr<string[]>(
        typeof state?.missing === "string" ? state.missing : undefined,
        [],
      ),
      ...(backupAt === undefined
        ? {}
        : {
            lastBackup: {
              ok: state?.backup_ok === 1,
              at: backupAt,
              ...(backupKey === undefined ? {} : { objectKey: backupKey }),
            },
          }),
    };
  });
  return {
    servers: servers.map(toSummary),
    resources,
    pendingApprovals: store.countWithStatus("awaiting_approval"),
    recentRevisions: store.revisions(20).map(toRevisionSummary),
  };
});
