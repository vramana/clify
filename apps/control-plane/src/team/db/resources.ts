/** What the status page shows per resource: missing variables, last deploy, last backup. */
import type { Storage } from "../../lib/sql.ts";
import { json, num, optNum, optStr, rows, run, str } from "./schema.ts";

/** One resource of one environment of a link. */
export interface ResourceRef {
  readonly linkId: string;
  readonly environment: string;
  readonly resourceKey: string;
}

export interface LastDeploy {
  readonly commandId: string;
  readonly commitSha: string;
  readonly ok: boolean;
  readonly finishedAt: number;
}

export interface LastBackup {
  readonly ok: boolean;
  readonly at: number;
  readonly objectKey?: string;
}

export interface ResourceState {
  /** Required variables without a value, by name. */
  readonly missing: ReadonlyArray<string>;
  readonly lastDeploy?: LastDeploy;
  readonly lastBackup?: LastBackup;
}

export interface ResourceStates {
  /** Empty state for a resource never seen. */
  get(ref: ResourceRef): ResourceState;
  /** Replaces the given parts; the others keep their value. */
  update(
    ref: ResourceRef,
    patch: {
      readonly missing?: ReadonlyArray<string>;
      readonly deploy?: LastDeploy;
      readonly backup?: LastBackup;
    },
  ): void;
  forgetLink(linkId: string): void;
}

const WHERE = "WHERE link_id = ? AND environment = ? AND resource_key = ?";

export const makeResourceStates = (storage: Storage): ResourceStates => ({
  get: (ref) => {
    const r = rows(
      storage,
      `SELECT * FROM resource_state ${WHERE}`,
      ref.linkId,
      ref.environment,
      ref.resourceKey,
    )[0];
    if (!r) return { missing: [] };
    const deployCommand = optStr(r.deploy_command_id);
    const backupAt = optNum(r.backup_at);
    const backupKey = optStr(r.backup_key);
    return {
      missing: json<string[]>(r.missing, []),
      ...(deployCommand === undefined
        ? {}
        : {
            lastDeploy: {
              commandId: deployCommand,
              commitSha: str(r.deploy_commit),
              ok: r.deploy_ok === 1,
              finishedAt: num(r.deploy_at),
            },
          }),
      ...(backupAt === undefined
        ? {}
        : {
            lastBackup: {
              ok: r.backup_ok === 1,
              at: backupAt,
              ...(backupKey === undefined ? {} : { objectKey: backupKey }),
            },
          }),
    };
  },

  update: (ref, patch) => {
    const key = [ref.linkId, ref.environment, ref.resourceKey] as const;
    run(
      storage,
      "INSERT OR IGNORE INTO resource_state (link_id, environment, resource_key) VALUES (?, ?, ?)",
      ...key,
    );
    if (patch.missing !== undefined) {
      run(
        storage,
        `UPDATE resource_state SET missing = ? ${WHERE}`,
        JSON.stringify(patch.missing),
        ...key,
      );
    }
    if (patch.deploy !== undefined) {
      const d = patch.deploy;
      run(
        storage,
        `UPDATE resource_state SET deploy_command_id = ?, deploy_commit = ?, deploy_ok = ?, deploy_at = ? ${WHERE}`,
        d.commandId,
        d.commitSha,
        d.ok ? 1 : 0,
        d.finishedAt,
        ...key,
      );
    }
    if (patch.backup !== undefined) {
      const b = patch.backup;
      run(
        storage,
        `UPDATE resource_state SET backup_ok = ?, backup_at = ?, backup_key = ? ${WHERE}`,
        b.ok ? 1 : 0,
        b.at,
        b.objectKey ?? null,
        ...key,
      );
    }
  },

  forgetLink: (linkId) => run(storage, "DELETE FROM resource_state WHERE link_id = ?", linkId),
});
