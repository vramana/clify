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
import type { TeamEffect } from "./common.ts";
import { toRevisionSummary } from "./db/index.ts";
import { replan } from "./plan.ts";
import { serverStatuses, toSummary } from "./servers.ts";
import { Directory, Runtime, TeamContext, rpc, teamError } from "./services.ts";
import { recheckHeld } from "./plan.ts";
import { type VariableInput, writeVariable } from "./settings.ts";

export const init = (input: { teamId: string; name: string }): TeamEffect<void> =>
  Effect.gen(function* () {
    const { db } = yield* TeamContext;
    const existing = db.settings.read().teamId;
    if (existing !== "" && existing !== input.teamId) {
      return yield* teamError("team already initialized with another id");
    }
    db.settings.update({ teamId: input.teamId, name: input.name });
  });

export const listLinks = Effect.map(TeamContext, ({ db }): ReadonlyArray<Link> => db.links.list());

export const linkRepo = (input: {
  repository: string;
  installationId: number;
  path: string;
  defaultServerId: ServerId;
}): TeamEffect<Link> =>
  Effect.gen(function* () {
    const { db } = yield* TeamContext;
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
    if (!db.servers.get(input.defaultServerId)) return yield* teamError("unknown server");
    const owner = yield* rpc("installation lookup", () =>
      directory.teamForInstallation(input.installationId),
    );
    if (owner !== db.settings.read().teamId) {
      return yield* teamError("this GitHub App installation is not linked to the team");
    }
    if (db.links.list().some((l) => l.repository === repository && l.path === path)) {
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
    db.links.add(link);
    return link;
  });

export const unlinkRepo = (linkId: string): TeamEffect<void> =>
  Effect.gen(function* () {
    const { db } = yield* TeamContext;
    if (!db.links.get(linkId)) return yield* teamError("unknown link");
    const applied = db.journal.applied({ linkId });
    if (applied.length > 0) {
      return yield* teamError(
        `the link still manages ${applied.length} running resource(s); remove them from the config file and push first`,
      );
    }
    if (db.revisions.withStatus("applying").some((r) => r.linkId === linkId)) {
      return yield* teamError("a revision of this link is being applied");
    }
    db.links.remove(linkId);
  });

export { replan };

export const listRevisions = (limit: number) =>
  Effect.map(TeamContext, ({ db }): ReadonlyArray<RevisionSummary> =>
    db.revisions.list(Math.max(1, Math.min(200, Math.floor(limit)))).map(toRevisionSummary),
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
  const { db } = yield* TeamContext;
  const servers = yield* serverStatuses;
  const groups = new Map(
    servers.flatMap((s) => (s.status?.groups ?? []).map((g) => [`${s.id}\u0000${g.id}`, g])),
  );
  const domains = db.journal.domains();
  const resources: ResourceStatus[] = db.journal.applied().map((r) => {
    const ref = { linkId: r.linkId, environment: r.environment, resourceKey: r.resource.key };
    const state = db.resources.get(ref);
    const group = groups.get(`${r.serverId}\u0000${r.groupId}`);
    return {
      ...ref,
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
      ...(state.lastDeploy === undefined ? {} : { lastDeploy: state.lastDeploy }),
      ...(group === undefined ? {} : { health: group.state }),
      missingVariables: [...state.missing],
      ...(state.lastBackup === undefined ? {} : { lastBackup: state.lastBackup }),
    };
  });
  return {
    servers: servers.map(toSummary),
    resources,
    pendingApprovals: db.revisions.withStatus("awaiting_approval").length,
    recentRevisions: db.revisions.list(20).map(toRevisionSummary),
  };
});
