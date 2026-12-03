/**
 * What the directory records about the GitHub App: its credentials, the OAuth-style states
 * of the setup and install redirects, and the installations linked to teams.
 *
 * The private key and webhook secret are encrypted at rest. States are stored as SHA-256
 * hashes, expire after `STATE_TTL_MS` and are single use.
 */
import type { GithubAppCredentials, TeamId, UserId } from "../contracts.ts";
import { type SecretBox, randomToken, sha256Hex } from "../lib/crypto.ts";
import type { Storage } from "../lib/sql.ts";
import { verifyWebhookSignature } from "../github/webhook.ts";

export const STATE_TTL_MS = 10 * 60_000;

const SECRET_AAD = {
  privateKey: "directory:github:private_key",
  webhookSecret: "directory:github:webhook_secret",
};

/** manifest: creating the App. install: installing it on an account for a team. */
export type StatePurpose = "manifest" | "install";

export interface GithubApp {
  /** The App without its secrets, or undefined before setup. Does not decrypt. */
  summary(): { readonly appId: number; readonly slug: string } | undefined;
  credentials(): Promise<GithubAppCredentials | null>;
  /** Encrypts and stores the credentials, replacing any earlier ones. */
  save(app: GithubAppCredentials): Promise<void>;
  /** False before setup or when the signature does not match the stored webhook secret. */
  verifyWebhook(body: string, signature: string | null): Promise<boolean>;

  issueState(purpose: StatePurpose, userId: UserId, teamId: TeamId): Promise<string>;
  /** Deletes the state. Undefined when unknown, expired, or issued for another purpose or user. */
  consumeState(
    state: string,
    purpose: StatePurpose,
    userId: UserId,
  ): Promise<{ readonly teamId: TeamId } | undefined>;

  teamForInstallation(installationId: number): TeamId | null;
  installationsOf(teamId: TeamId): Array<{ installationId: number; account: string }>;
  /**
   * Links the installation to the team. A null `account` keeps the recorded one.
   * Returns false, and changes nothing, when another team has linked it.
   */
  link(teamId: TeamId, installationId: number, account: string | null): boolean;
  /** Records an installation seen in a webhook, without a team. Keeps an existing link. */
  record(installationId: number, account: string): void;
  remove(installationId: number): void;
}

type AppRow = { app_id: number; slug: string; private_key: string; webhook_secret: string };

export const makeGithubApp = (
  storage: Storage,
  now: () => number,
  secrets: () => Promise<SecretBox>,
): GithubApp => {
  const sql = storage.sql;
  const row = () =>
    sql
      .exec<AppRow>("SELECT app_id, slug, private_key, webhook_secret FROM github_app")
      .toArray()[0];

  return {
    summary: () => {
      const app = row();
      return app && { appId: app.app_id, slug: app.slug };
    },

    credentials: async () => {
      const app = row();
      if (!app) return null;
      const box = await secrets();
      const [privateKeyPem, webhookSecret] = await Promise.all([
        box.decrypt(app.private_key, SECRET_AAD.privateKey),
        box.decrypt(app.webhook_secret, SECRET_AAD.webhookSecret),
      ]);
      return { appId: app.app_id, slug: app.slug, privateKeyPem, webhookSecret };
    },

    save: async (app) => {
      const box = await secrets();
      const [privateKey, webhookSecret] = await Promise.all([
        box.encrypt(app.privateKeyPem, SECRET_AAD.privateKey),
        box.encrypt(app.webhookSecret, SECRET_AAD.webhookSecret),
      ]);
      sql.exec(
        `INSERT OR REPLACE INTO github_app (id, app_id, slug, private_key, webhook_secret, created_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
        app.appId,
        app.slug,
        privateKey,
        webhookSecret,
        now(),
      );
    },

    verifyWebhook: async (body, signature) => {
      const app = row();
      if (!app) return false;
      const box = await secrets();
      const secret = await box.decrypt(app.webhook_secret, SECRET_AAD.webhookSecret);
      return verifyWebhookSignature(secret, body, signature);
    },

    issueState: async (purpose, userId, teamId) => {
      const state = randomToken();
      const hash = await sha256Hex(state);
      const t = now();
      sql.exec("DELETE FROM github_states WHERE expires_at <= ?", t);
      sql.exec(
        "INSERT INTO github_states (hash, purpose, user_id, team_id, expires_at) VALUES (?, ?, ?, ?, ?)",
        hash,
        purpose,
        userId,
        teamId,
        t + STATE_TTL_MS,
      );
      return state;
    },

    consumeState: async (state, purpose, userId) => {
      const found = sql
        .exec<{ purpose: string; user_id: string; team_id: string; expires_at: number }>(
          "DELETE FROM github_states WHERE hash = ? RETURNING purpose, user_id, team_id, expires_at",
          await sha256Hex(state),
        )
        .toArray()[0];
      if (
        !found ||
        found.purpose !== purpose ||
        found.user_id !== userId ||
        found.expires_at <= now()
      ) {
        return undefined;
      }
      return { teamId: found.team_id };
    },

    teamForInstallation: (installationId) =>
      sql
        .exec<{ team_id: string | null }>(
          "SELECT team_id FROM installations WHERE installation_id = ?",
          installationId,
        )
        .toArray()[0]?.team_id ?? null,

    installationsOf: (teamId) =>
      sql
        .exec<{ installation_id: number; account: string }>(
          "SELECT installation_id, account FROM installations WHERE team_id = ? ORDER BY created_at",
          teamId,
        )
        .toArray()
        .map((r) => ({ installationId: r.installation_id, account: r.account })),

    link: (teamId, installationId, account) =>
      storage.transactionSync(() => {
        const existing = sql
          .exec<{ team_id: string | null }>(
            "SELECT team_id FROM installations WHERE installation_id = ?",
            installationId,
          )
          .toArray()[0];
        if (existing?.team_id && existing.team_id !== teamId) return false;
        sql.exec(
          `INSERT INTO installations (installation_id, team_id, account, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (installation_id) DO UPDATE SET
             team_id = excluded.team_id,
             account = CASE WHEN ? IS NULL THEN installations.account ELSE excluded.account END`,
          installationId,
          teamId,
          account ?? "",
          now(),
          account,
        );
        return true;
      }),

    record: (installationId, account) => {
      sql.exec(
        `INSERT INTO installations (installation_id, team_id, account, created_at) VALUES (?, NULL, ?, ?)
         ON CONFLICT (installation_id) DO UPDATE SET account = excluded.account`,
        installationId,
        account,
        now(),
      );
    },

    remove: (installationId) => {
      sql.exec("DELETE FROM installations WHERE installation_id = ?", installationId);
    },
  };
};
