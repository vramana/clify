/**
 * Team settings: identity, integrations and small caches in the `kv` table, plus the S3
 * storages. Secrets arrive sealed; this module never sees plaintext.
 */
import type { Storage } from "../../lib/sql.ts";
import { atomic, json, num, rows, run, str } from "./schema.ts";

export interface DefaultBranch {
  readonly branch: string;
  /** When it was read from GitHub. */
  readonly at: number;
}

export interface StoredSettings {
  /** "" before `init`. */
  readonly teamId: string;
  /** "" before `init`. */
  readonly name: string;
  readonly cloudflare?: { readonly sealedToken: string; readonly accountId: string };
  /** Sealed webhook URL. */
  readonly alertWebhook?: string;
  readonly backupPublicKey?: string;
  /** Last successful refresh of the template catalog; absent while nothing is cached. */
  readonly templatesFetchedAt?: number;
  /** Last failed refresh, 0 when none failed. */
  readonly templatesFailedAt: number;
  /** Cached default branch per repository. */
  readonly defaultBranches: ReadonlyMap<string, DefaultBranch>;
}

/** Fields to change. `null` clears an optional setting. */
export interface SettingsPatch {
  readonly teamId?: string;
  readonly name?: string;
  readonly cloudflare?: StoredSettings["cloudflare"] | null;
  readonly alertWebhook?: string | null;
  readonly backupPublicKey?: string;
  readonly templatesFetchedAt?: number;
  readonly templatesFailedAt?: number;
  readonly defaultBranch?: DefaultBranch & { readonly repository: string };
}

export interface S3Storage {
  readonly name: string;
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  /** Sealed secret access key. */
  readonly secret: string;
  readonly pathStyle: boolean;
}

export interface Settings {
  read(): StoredSettings;
  update(patch: SettingsPatch): void;
  storages(): S3Storage[];
  /** Adds or replaces the storage with this name. */
  putStorage(storage: S3Storage): void;
  deleteStorage(name: string): void;
}

const KEY = {
  teamId: "team_id",
  name: "team_name",
  cloudflare: "cloudflare",
  cloudflareAccount: "cloudflare_account",
  alertWebhook: "alert_webhook",
  backupKey: "backup_public_key",
  templatesFetchedAt: "templates_fetched_at",
  templatesFailedAt: "templates_failed_at",
} as const;
const DEFAULT_BRANCH = "default_branch:";

export const makeSettings = (storage: Storage): Settings => {
  const put = (key: string, value: string | null) => {
    if (value === null) run(storage, "DELETE FROM kv WHERE k = ?", key);
    else run(storage, "INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", key, value);
  };

  return {
    read: () => {
      const kv = new Map(
        rows<{ k: string; v: string }>(storage, "SELECT k, v FROM kv").map((r) => [r.k, r.v]),
      );
      const sealedToken = kv.get(KEY.cloudflare);
      const accountId = kv.get(KEY.cloudflareAccount);
      const alertWebhook = kv.get(KEY.alertWebhook);
      const backupPublicKey = kv.get(KEY.backupKey);
      const fetchedAt = kv.get(KEY.templatesFetchedAt);
      const defaultBranches = new Map<string, DefaultBranch>();
      for (const [k, v] of kv) {
        if (!k.startsWith(DEFAULT_BRANCH)) continue;
        const cached = json<DefaultBranch | null>(v, null);
        if (cached) defaultBranches.set(k.slice(DEFAULT_BRANCH.length), cached);
      }
      return {
        teamId: str(kv.get(KEY.teamId)),
        name: str(kv.get(KEY.name)),
        ...(sealedToken === undefined || accountId === undefined
          ? {}
          : { cloudflare: { sealedToken, accountId } }),
        ...(alertWebhook === undefined ? {} : { alertWebhook }),
        ...(backupPublicKey === undefined ? {} : { backupPublicKey }),
        ...(fetchedAt === undefined ? {} : { templatesFetchedAt: Number(fetchedAt) }),
        templatesFailedAt: Number(kv.get(KEY.templatesFailedAt) ?? "0"),
        defaultBranches,
      };
    },

    update: (patch) =>
      atomic(storage, () => {
        if (patch.teamId !== undefined) put(KEY.teamId, patch.teamId);
        if (patch.name !== undefined) put(KEY.name, patch.name);
        if (patch.cloudflare !== undefined) {
          put(KEY.cloudflare, patch.cloudflare?.sealedToken ?? null);
          put(KEY.cloudflareAccount, patch.cloudflare?.accountId ?? null);
        }
        if (patch.alertWebhook !== undefined) put(KEY.alertWebhook, patch.alertWebhook);
        if (patch.backupPublicKey !== undefined) put(KEY.backupKey, patch.backupPublicKey);
        if (patch.templatesFetchedAt !== undefined) {
          put(KEY.templatesFetchedAt, String(patch.templatesFetchedAt));
        }
        if (patch.templatesFailedAt !== undefined) {
          put(KEY.templatesFailedAt, String(patch.templatesFailedAt));
        }
        if (patch.defaultBranch !== undefined) {
          const { repository, branch, at } = patch.defaultBranch;
          put(`${DEFAULT_BRANCH}${repository}`, JSON.stringify({ branch, at }));
        }
      }),

    storages: () =>
      rows(storage, "SELECT * FROM s3_storages ORDER BY name").map((r) => ({
        name: str(r.name),
        endpoint: str(r.endpoint),
        region: str(r.region),
        bucket: str(r.bucket),
        accessKeyId: str(r.access_key_id),
        secret: str(r.secret),
        pathStyle: num(r.path_style) === 1,
      })),

    putStorage: (s) =>
      run(
        storage,
        "INSERT OR REPLACE INTO s3_storages (name, endpoint, region, bucket, access_key_id, secret, path_style) VALUES (?, ?, ?, ?, ?, ?, ?)",
        s.name,
        s.endpoint,
        s.region,
        s.bucket,
        s.accessKeyId,
        s.secret,
        s.pathStyle ? 1 : 0,
      ),

    deleteStorage: (name) => run(storage, "DELETE FROM s3_storages WHERE name = ?", name),
  };
};
