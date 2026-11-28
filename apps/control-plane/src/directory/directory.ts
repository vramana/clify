/**
 * Directory domain logic: users, passkeys, sessions, teams, tokens, GitHub App and domain
 * claims. Runs inside the DirectoryDO on its SQLite storage; tests run it on bun:sqlite.
 */
import { Effect, Schema } from "effect";
import type {
  DirectoryRpc,
  GithubAppCredentials,
  Principal,
  Role,
  Scope,
  ServerId,
  TeamId,
  UserId,
} from "../contracts.ts";
import {
  type SecretBox,
  randomBytes,
  randomId,
  randomToken,
  sha256Hex,
  timingSafeEqual,
  toBase64Url,
} from "../lib/crypto.ts";
import { migrate, type Storage } from "../lib/sql.ts";
import type {
  AssertionCredential,
  RegisterOptionsBody,
  RegistrationCredential,
} from "../auth/schemas.ts";
import {
  ES256,
  RS256,
  type RelyingParty,
  WebAuthnError,
  relyingParty,
  verifyAssertion,
  verifyRegistration,
} from "../auth/webauthn.ts";
import {
  type Fetch,
  GithubError,
  appJwt,
  exchangeManifestCode,
  getInstallation,
  importPrivateKey,
  manifestFormHtml,
  updateHookSecret,
} from "../github/app.ts";
import { verifyWebhookSignature } from "../github/webhook.ts";
import { migrations } from "./migrations.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const SESSION_TTL_MS = 30 * DAY;
export const CHALLENGE_TTL_MS = 5 * MINUTE;
export const REAUTH_TTL_MS = 5 * MINUTE;
export const INVITE_TTL_MS = 7 * DAY;
export const ENROLLMENT_TTL_MS = 60 * MINUTE;
const STATE_TTL_MS = 10 * MINUTE;
const RECOVERY_CODE_COUNT = 10;
const API_TOKEN_TOUCH_MS = MINUTE;

export class DirectoryError extends Schema.TaggedError<DirectoryError>()("DirectoryError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

const deny = (status: number, message: string) => new DirectoryError({ status, message });

/** Result of an /auth or /github flow, mapped to an HTTP response by the router. */
export type Outcome<T extends object = {}> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly status: number; readonly error: string };

export interface SessionInfo {
  readonly principal: Extract<Principal, { kind: "user" }>;
  readonly userName: string;
  readonly recentlyVerified: boolean;
}

export interface CreationOptions {
  readonly challenge: string;
  readonly rp: { readonly id: string; readonly name: string };
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string };
  readonly pubKeyCredParams: ReadonlyArray<{ readonly type: "public-key"; readonly alg: number }>;
  readonly authenticatorSelection: {
    readonly residentKey: "required";
    readonly userVerification: "preferred";
  };
  readonly attestation: "none";
  readonly timeout: number;
  readonly excludeCredentials: ReadonlyArray<CredentialDescriptor>;
}

export interface RequestOptions {
  readonly challenge: string;
  readonly rpId: string;
  readonly allowCredentials: ReadonlyArray<CredentialDescriptor>;
  readonly userVerification: "preferred";
  readonly timeout: number;
}

export interface CredentialDescriptor {
  readonly type: "public-key";
  readonly id: string;
  readonly transports?: ReadonlyArray<string>;
}

/** Everything the Directory does beyond `DirectoryRpc`: the /auth and /github flows. */
export interface DirectoryAuth {
  resolveSession(input: {
    readonly sessionToken: string;
    readonly teamId?: TeamId;
  }): Promise<SessionInfo | null>;
  registerOptions(
    input: RegisterOptionsBody & { readonly sessionToken?: string },
  ): Promise<Outcome<{ challengeId: string; publicKey: CreationOptions }>>;
  registerVerify(input: {
    readonly challengeId: string;
    readonly credential: RegistrationCredential;
    readonly sessionToken?: string;
  }): Promise<Outcome<{ recoveryCodes?: ReadonlyArray<string>; sessionToken?: string }>>;
  loginOptions(): Promise<{ challengeId: string; publicKey: RequestOptions }>;
  loginVerify(input: {
    readonly challengeId: string;
    readonly credential: AssertionCredential;
  }): Promise<Outcome<{ sessionToken: string }>>;
  reauthOptions(input: {
    readonly sessionToken: string;
  }): Promise<Outcome<{ challengeId: string; publicKey: RequestOptions }>>;
  reauthVerify(input: {
    readonly sessionToken: string;
    readonly challengeId: string;
    readonly credential: AssertionCredential;
  }): Promise<Outcome>;
  recover(code: string): Promise<Outcome<{ sessionToken: string }>>;
  logout(sessionToken: string): Promise<void>;

  verifyGithubWebhook(body: string, signature: string | null): Promise<boolean>;
  recordInstallation(installationId: number, account: string): Promise<void>;
  removeInstallation(installationId: number): Promise<void>;
  githubSetup(input: { userId: UserId; teamId: TeamId }): Promise<Outcome<{ html: string }>>;
  githubCallback(input: { userId: UserId; code: string; state: string }): Promise<Outcome>;
  githubInstallStart(input: {
    userId: UserId;
    teamId: TeamId;
  }): Promise<Outcome<{ redirect: string }>>;
  githubInstalled(input: {
    userId: UserId;
    installationId: number;
    state: string;
  }): Promise<Outcome>;
}

export type Directory = DirectoryRpc & DirectoryAuth;

export interface DirectoryDeps {
  readonly storage: Storage;
  readonly secrets: () => Promise<SecretBox>;
  readonly publicUrl: string;
  readonly setupToken: string | undefined;
  readonly now: () => number;
  readonly fetch: Fetch;
  /** Calls `TeamRpc.init` on the new team's Durable Object. */
  readonly initTeam: (input: { teamId: TeamId; name: string }) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

type UserRow = { id: string; name: string; handle: string; created_at: number };
type CredentialRow = {
  id: string;
  user_id: string;
  public_key: string;
  alg: number;
  sign_count: number;
  transports: string;
};
type SessionRow = { hash: string; user_id: string; expires_at: number; verified_until: number };
type MembershipRow = { team_id: string; name: string; role: string };
type ApiTokenRow = {
  id: string;
  team_id: string;
  name: string;
  scopes: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
};
type GithubAppRow = {
  app_id: number;
  slug: string;
  private_key: string;
  webhook_secret: string;
};

type ChallengeContext =
  | { readonly kind: "setup"; readonly name: string; readonly handle: string }
  | {
      readonly kind: "invite";
      readonly name: string;
      readonly handle: string;
      readonly inviteHash: string;
    }
  | { readonly kind: "passkey"; readonly userId: UserId }
  | { readonly kind: "login" }
  | { readonly kind: "reauth"; readonly userId: UserId; readonly sessionHash: string };

const SECRET_AAD = {
  privateKey: "directory:github:private_key",
  webhookSecret: "directory:github:webhook_secret",
};

const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

const recoveryCode = (): string => {
  const chars = [...randomBytes(10)].map((b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]);
  return `${chars.slice(0, 5).join("")}-${chars.slice(5).join("")}`;
};

const normalizeRecoveryCode = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, "");

const normalizeHostname = (hostname: string) => hostname.trim().toLowerCase().replace(/\.$/, "");

const isRole = (value: string): value is Role => value === "owner" || value === "member";

const parseScopes = (json: string): Scope[] =>
  (JSON.parse(json) as string[]).filter(
    (s): s is Scope => s === "read" || s === "write" || s === "deploy",
  );

const toOutcome = <T extends object>(
  effect: Effect.Effect<T, DirectoryError | WebAuthnError | GithubError>,
): Promise<Outcome<T>> =>
  Effect.runPromise(
    effect.pipe(
      Effect.map((value): Outcome<T> => ({ ok: true, ...value })),
      Effect.catchTags({
        DirectoryError: (e) => Effect.succeed({ ok: false, status: e.status, error: e.message }),
        WebAuthnError: (e) =>
          Effect.succeed({
            ok: false,
            status: 400,
            error: `passkey verification failed: ${e.message}`,
          }),
        GithubError: (e) => Effect.succeed({ ok: false, status: 502, error: e.message }),
      }),
    ),
  );

const orThrow = <A>(effect: Effect.Effect<A, DirectoryError | GithubError>): Promise<A> =>
  Effect.runPromise(effect);

export const makeDirectory = (deps: DirectoryDeps): Directory => {
  const { storage, now } = deps;
  const sql = storage.sql;
  migrate(storage, migrations);
  const rp: RelyingParty = relyingParty(deps.publicUrl);

  const hash = (value: string) => Effect.promise(() => sha256Hex(value));
  const secrets = Effect.promise(() => deps.secrets());

  // -------------------------------------------------------------------------
  // Shared queries
  // -------------------------------------------------------------------------

  const userCount = () => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM users").one().n;

  const userById = (userId: string) =>
    sql.exec<UserRow>("SELECT * FROM users WHERE id = ?", userId).toArray()[0];

  const membershipsOf = (userId: string) =>
    sql
      .exec<MembershipRow>(
        `SELECT m.team_id, t.name, m.role FROM memberships m JOIN teams t ON t.id = m.team_id
         WHERE m.user_id = ? ORDER BY m.created_at, m.rowid`,
        userId,
      )
      .toArray();

  const credentialsOf = (userId: string): CredentialDescriptor[] =>
    sql
      .exec<{ id: string; transports: string }>(
        "SELECT id, transports FROM credentials WHERE user_id = ? ORDER BY created_at",
        userId,
      )
      .toArray()
      .map((c) => {
        const transports = JSON.parse(c.transports) as string[];
        return transports.length > 0
          ? { type: "public-key", id: c.id, transports }
          : { type: "public-key", id: c.id };
      });

  const liveSession = Effect.fnUntraced(function* (sessionToken: string) {
    const sessionHash = yield* hash(sessionToken);
    const session = sql
      .exec<SessionRow>(
        "SELECT hash, user_id, expires_at, verified_until FROM sessions WHERE hash = ? AND expires_at > ?",
        sessionHash,
        now(),
      )
      .toArray()[0];
    return session;
  });

  const requireSession = Effect.fnUntraced(function* (sessionToken: string | undefined) {
    const session = sessionToken ? yield* liveSession(sessionToken) : undefined;
    if (!session) return yield* deny(401, "not signed in");
    return session;
  });

  const insertSession = (userId: string, sessionHash: string) => {
    const t = now();
    sql.exec("DELETE FROM sessions WHERE expires_at <= ?", t);
    sql.exec(
      "INSERT INTO sessions (hash, user_id, created_at, expires_at, verified_until) VALUES (?, ?, ?, ?, ?)",
      sessionHash,
      userId,
      t,
      t + SESSION_TTL_MS,
      0,
    );
  };

  const newSession = Effect.fnUntraced(function* () {
    const token = randomToken();
    return { token, hash: yield* hash(token) };
  });

  const createChallenge = (purpose: "register" | "login" | "reauth", context: ChallengeContext) => {
    const t = now();
    sql.exec("DELETE FROM challenges WHERE expires_at <= ?", t);
    const id = randomId("ch");
    const challenge = randomToken();
    sql.exec(
      "INSERT INTO challenges (id, challenge, purpose, context, expires_at) VALUES (?, ?, ?, ?, ?)",
      id,
      challenge,
      purpose,
      JSON.stringify(context),
      t + CHALLENGE_TTL_MS,
    );
    return { id, challenge };
  };

  /** Single use: the row is deleted whether or not verification succeeds. */
  const consumeChallenge = Effect.fnUntraced(function* (
    id: string,
    purpose: "register" | "login" | "reauth",
  ) {
    const row = sql
      .exec<{ challenge: string; purpose: string; context: string; expires_at: number }>(
        "DELETE FROM challenges WHERE id = ? RETURNING challenge, purpose, context, expires_at",
        id,
      )
      .toArray()[0];
    if (!row || row.purpose !== purpose || row.expires_at <= now()) {
      return yield* deny(400, "challenge expired or unknown, try again");
    }
    return { challenge: row.challenge, context: JSON.parse(row.context) as ChallengeContext };
  });

  const liveInvite = (inviteHash: string) =>
    sql
      .exec<{ team_id: string; role: string }>(
        "SELECT team_id, role FROM invites WHERE hash = ? AND expires_at > ?",
        inviteHash,
        now(),
      )
      .toArray()[0];

  const insertUserWithCredential = (
    user: { id: string; name: string; handle: string },
    credential: { id: string; publicKey: string; alg: number; signCount: number },
    transports: ReadonlyArray<string>,
    recoveryHashes: ReadonlyArray<string>,
  ) => {
    const t = now();
    sql.exec(
      "INSERT INTO users (id, name, handle, created_at) VALUES (?, ?, ?, ?)",
      user.id,
      user.name,
      user.handle,
      t,
    );
    insertCredential(user.id, credential, transports);
    for (const h of recoveryHashes) {
      sql.exec(
        "INSERT INTO recovery_codes (hash, user_id, created_at) VALUES (?, ?, ?)",
        h,
        user.id,
        t,
      );
    }
  };

  const insertCredential = (
    userId: string,
    credential: { id: string; publicKey: string; alg: number; signCount: number },
    transports: ReadonlyArray<string>,
  ) => {
    sql.exec(
      `INSERT INTO credentials (id, user_id, public_key, alg, sign_count, transports, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      credential.id,
      userId,
      credential.publicKey,
      credential.alg,
      credential.signCount,
      JSON.stringify(transports),
      now(),
    );
  };

  const insertMembership = (teamId: string, userId: string, role: Role) =>
    sql.exec(
      "INSERT OR IGNORE INTO memberships (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
      teamId,
      userId,
      role,
      now(),
    );

  const verifyPasskey = Effect.fnUntraced(function* (
    challenge: string,
    credential: AssertionCredential,
  ) {
    if (credential.id !== credential.rawId) return yield* deny(400, "credential id mismatch");
    const stored = sql
      .exec<CredentialRow>("SELECT * FROM credentials WHERE id = ?", credential.id)
      .toArray()[0];
    if (!stored) return yield* deny(401, "unknown passkey");
    const user = userById(stored.user_id);
    if (!user) return yield* deny(401, "unknown passkey");
    const { userHandle } = credential.response;
    if (userHandle && userHandle !== user.handle) {
      return yield* deny(401, "passkey does not belong to this user");
    }
    const verified = yield* verifyAssertion({
      clientDataJSON: credential.response.clientDataJSON,
      authenticatorData: credential.response.authenticatorData,
      signature: credential.response.signature,
      expectedChallenge: challenge,
      rp,
      publicKey: stored.public_key,
      storedSignCount: stored.sign_count,
    });
    sql.exec(
      "UPDATE credentials SET sign_count = ?, last_used_at = ? WHERE id = ?",
      verified.signCount,
      now(),
      stored.id,
    );
    return user;
  });

  const requestOptions = (
    challenge: string,
    allowCredentials: ReadonlyArray<CredentialDescriptor>,
  ): RequestOptions => ({
    challenge,
    rpId: rp.rpId,
    allowCredentials,
    userVerification: "preferred",
    timeout: CHALLENGE_TTL_MS,
  });

  // -------------------------------------------------------------------------
  // GitHub helpers
  // -------------------------------------------------------------------------

  const githubRow = () => sql.exec<GithubAppRow>("SELECT * FROM github_app").toArray()[0];

  const loadGithubApp = Effect.fnUntraced(function* () {
    const row = githubRow();
    if (!row) return null;
    const box = yield* secrets;
    const [privateKeyPem, webhookSecret] = yield* Effect.promise(() =>
      Promise.all([
        box.decrypt(row.private_key, SECRET_AAD.privateKey),
        box.decrypt(row.webhook_secret, SECRET_AAD.webhookSecret),
      ]),
    );
    return { appId: row.app_id, slug: row.slug, privateKeyPem, webhookSecret };
  });

  const requireGithubApp = Effect.fnUntraced(function* () {
    const app = yield* loadGithubApp();
    if (!app) return yield* deny(409, "the GitHub App is not set up");
    return app;
  });

  const createState = Effect.fnUntraced(function* (
    purpose: "manifest" | "install",
    userId: string,
    teamId: string,
  ) {
    const t = now();
    sql.exec("DELETE FROM github_states WHERE expires_at <= ?", t);
    const state = randomToken();
    sql.exec(
      "INSERT INTO github_states (hash, purpose, user_id, team_id, expires_at) VALUES (?, ?, ?, ?, ?)",
      yield* hash(state),
      purpose,
      userId,
      teamId,
      t + STATE_TTL_MS,
    );
    return state;
  });

  const consumeState = Effect.fnUntraced(function* (
    state: string,
    purpose: "manifest" | "install",
    userId: string,
  ) {
    const row = sql
      .exec<{ purpose: string; user_id: string; team_id: string; expires_at: number }>(
        "DELETE FROM github_states WHERE hash = ? RETURNING purpose, user_id, team_id, expires_at",
        yield* hash(state),
      )
      .toArray()[0];
    if (!row || row.purpose !== purpose || row.user_id !== userId || row.expires_at <= now()) {
      return yield* deny(400, "invalid or expired state, start again");
    }
    return { teamId: row.team_id };
  });

  const storeGithubApp = Effect.fnUntraced(function* (app: GithubAppCredentials) {
    yield* importPrivateKey(app.privateKeyPem);
    const box = yield* secrets;
    const [privateKey, webhookSecret] = yield* Effect.promise(() =>
      Promise.all([
        box.encrypt(app.privateKeyPem, SECRET_AAD.privateKey),
        box.encrypt(app.webhookSecret, SECRET_AAD.webhookSecret),
      ]),
    );
    sql.exec(
      `INSERT OR REPLACE INTO github_app (id, app_id, slug, private_key, webhook_secret, created_at)
       VALUES (1, ?, ?, ?, ?, ?)`,
      app.appId,
      app.slug,
      privateKey,
      webhookSecret,
      now(),
    );
  });

  const linkInstallationRow = Effect.fnUntraced(function* (
    teamId: string,
    installationId: number,
    account: string | null,
  ) {
    const existing = sql
      .exec<{ team_id: string | null }>(
        "SELECT team_id FROM installations WHERE installation_id = ?",
        installationId,
      )
      .toArray()[0];
    if (existing?.team_id && existing.team_id !== teamId) {
      return yield* deny(409, "this installation is linked to another team");
    }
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
  });

  // -------------------------------------------------------------------------
  // DirectoryRpc
  // -------------------------------------------------------------------------

  const resolveSessionEffect = Effect.fnUntraced(function* (
    sessionToken: string,
    teamId: string | undefined,
  ) {
    const session = yield* liveSession(sessionToken);
    if (!session) return null;
    const user = userById(session.user_id);
    if (!user) return null;
    const teams = membershipsOf(user.id);
    const team = teams.find((m) => m.team_id === teamId) ?? teams[0];
    if (!team || !isRole(team.role)) return null;
    const info: SessionInfo = {
      principal: { kind: "user", userId: user.id, teamId: team.team_id, role: team.role },
      userName: user.name,
      recentlyVerified: session.verified_until > now(),
    };
    return info;
  });

  const authenticateToken = Effect.fnUntraced(function* (apiToken: string) {
    const row = sql
      .exec<ApiTokenRow>("SELECT * FROM api_tokens WHERE hash = ?", yield* hash(apiToken))
      .toArray()[0];
    const t = now();
    if (!row || (row.expires_at !== null && row.expires_at <= t)) return null;
    if (row.last_used_at === null || t - row.last_used_at > API_TOKEN_TOUCH_MS) {
      sql.exec("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", t, row.id);
    }
    const principal: Principal = {
      kind: "token",
      tokenId: row.id,
      teamId: row.team_id,
      scopes: parseScopes(row.scopes),
    };
    return principal;
  });

  const rpc: DirectoryRpc = {
    authenticate: (input) =>
      Effect.runPromise(
        Effect.gen(function* () {
          if (input.apiToken) return yield* authenticateToken(input.apiToken);
          if (input.sessionToken) {
            const info = yield* resolveSessionEffect(input.sessionToken, input.teamId);
            return info?.principal ?? null;
          }
          return null;
        }),
      ),

    teamsOfUser: async (userId) =>
      membershipsOf(userId).flatMap((m) =>
        isRole(m.role) ? [{ teamId: m.team_id, name: m.name, role: m.role }] : [],
      ),

    teamForInstallation: async (installationId) =>
      sql
        .exec<{ team_id: string | null }>(
          "SELECT team_id FROM installations WHERE installation_id = ?",
          installationId,
        )
        .toArray()[0]?.team_id ?? null,

    linkInstallation: (teamId, installationId) =>
      orThrow(linkInstallationRow(teamId, installationId, null)),

    githubApp: () => Effect.runPromise(loadGithubApp()),

    authenticateAgent: async (agentToken) => {
      const row = sql
        .exec<{ team_id: string; server_id: string }>(
          "SELECT team_id, server_id FROM agent_tokens WHERE hash = ?",
          await sha256Hex(agentToken),
        )
        .toArray()[0];
      return row ? { teamId: row.team_id, serverId: row.server_id } : null;
    },

    createEnrollment: async (teamId, serverId) => {
      const token = randomToken();
      const t = now();
      const expiresAt = t + ENROLLMENT_TTL_MS;
      sql.exec("DELETE FROM enrollments WHERE expires_at <= ?", t);
      sql.exec(
        "INSERT INTO enrollments (hash, team_id, server_id, expires_at) VALUES (?, ?, ?, ?)",
        await sha256Hex(token),
        teamId,
        serverId,
        expiresAt,
      );
      return { token, expiresAt };
    },

    redeemEnrollment: async (token, hostname) => {
      const enrollmentHash = await sha256Hex(token);
      const agentToken = randomToken();
      const agentHash = await sha256Hex(agentToken);
      return storage.transactionSync(() => {
        const row = sql
          .exec<{ team_id: string; server_id: string; expires_at: number }>(
            "DELETE FROM enrollments WHERE hash = ? RETURNING team_id, server_id, expires_at",
            enrollmentHash,
          )
          .toArray()[0];
        if (!row || row.expires_at <= now()) return null;
        sql.exec(
          `INSERT OR REPLACE INTO agent_tokens (server_id, hash, team_id, hostname, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          row.server_id,
          agentHash,
          row.team_id,
          hostname,
          now(),
        );
        return { teamId: row.team_id, serverId: row.server_id, agentToken };
      });
    },

    revokeAgent: async (serverId: ServerId) => {
      sql.exec("DELETE FROM agent_tokens WHERE server_id = ?", serverId);
      sql.exec("DELETE FROM enrollments WHERE server_id = ?", serverId);
    },

    claimDomains: async (teamId, hostnames) => {
      const wanted = [...new Set(hostnames.map(normalizeHostname))];
      return storage.transactionSync(() => {
        const conflicts = wanted.filter((hostname) => {
          const owner = sql
            .exec<{ team_id: string }>(
              "SELECT team_id FROM domain_claims WHERE hostname = ?",
              hostname,
            )
            .toArray()[0];
          return owner !== undefined && owner.team_id !== teamId;
        });
        // All or nothing, like the plans that claim them.
        if (conflicts.length > 0) return { conflicts };
        for (const hostname of wanted) {
          sql.exec(
            "INSERT OR IGNORE INTO domain_claims (hostname, team_id, created_at) VALUES (?, ?, ?)",
            hostname,
            teamId,
            now(),
          );
        }
        return { conflicts: [] };
      });
    },

    releaseDomains: async (teamId, hostnames) => {
      for (const hostname of hostnames) {
        sql.exec(
          "DELETE FROM domain_claims WHERE hostname = ? AND team_id = ?",
          normalizeHostname(hostname),
          teamId,
        );
      }
    },

    listMembers: async (teamId) =>
      sql
        .exec<{ user_id: string; name: string; role: string; created_at: number }>(
          `SELECT m.user_id, u.name, m.role, m.created_at FROM memberships m
           JOIN users u ON u.id = m.user_id WHERE m.team_id = ? ORDER BY m.created_at, m.rowid`,
          teamId,
        )
        .toArray()
        .flatMap((m) =>
          isRole(m.role)
            ? [{ userId: m.user_id, name: m.name, role: m.role, createdAt: m.created_at }]
            : [],
        ),

    createInvite: async (teamId, role) => {
      const token = randomToken();
      const t = now();
      const expiresAt = t + INVITE_TTL_MS;
      sql.exec("DELETE FROM invites WHERE expires_at <= ?", t);
      sql.exec(
        "INSERT INTO invites (hash, team_id, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        await sha256Hex(token),
        teamId,
        role,
        t,
        expiresAt,
      );
      return { url: `${deps.publicUrl}/invite/${token}`, expiresAt };
    },

    removeMember: async (teamId, userId) => {
      storage.transactionSync(() => {
        const owners = sql
          .exec<{ user_id: string }>(
            "SELECT user_id FROM memberships WHERE team_id = ? AND role = 'owner'",
            teamId,
          )
          .toArray();
        if (owners.length === 1 && owners[0]!.user_id === userId) {
          throw new Error("cannot remove the last owner of a team");
        }
        sql.exec("DELETE FROM memberships WHERE team_id = ? AND user_id = ?", teamId, userId);
      });
    },

    listApiTokens: async (teamId) =>
      sql
        .exec<ApiTokenRow>("SELECT * FROM api_tokens WHERE team_id = ? ORDER BY created_at", teamId)
        .toArray()
        .map((row) => ({
          id: row.id,
          name: row.name,
          scopes: parseScopes(row.scopes),
          createdAt: row.created_at,
          ...(row.last_used_at === null ? {} : { lastUsedAt: row.last_used_at }),
          ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
        })),

    createApiToken: async ({ teamId, name, scopes, expiresInDays }) => {
      const trimmed = name.trim();
      if (trimmed.length === 0 || trimmed.length > 64)
        throw new Error("name must be 1-64 characters");
      const valid = new Set<Scope>(["read", "write", "deploy"]);
      if (scopes.length === 0 || scopes.some((s) => !valid.has(s)))
        throw new Error("invalid scopes");
      if (
        expiresInDays !== null &&
        (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650)
      ) {
        throw new Error("expiresInDays must be between 1 and 3650");
      }
      const id = randomId("tok");
      const token = `clify_${randomToken()}`;
      const t = now();
      sql.exec(
        `INSERT INTO api_tokens (id, hash, team_id, name, scopes, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        await sha256Hex(token),
        teamId,
        trimmed,
        JSON.stringify([...new Set(scopes)]),
        t,
        expiresInDays === null ? null : t + expiresInDays * DAY,
      );
      return { id, token };
    },

    revokeApiToken: async (teamId, tokenId) => {
      sql.exec("DELETE FROM api_tokens WHERE id = ? AND team_id = ?", tokenId, teamId);
    },

    githubAppStatus: async () => {
      const row = githubRow();
      if (!row) return { configured: false };
      return {
        configured: true,
        slug: row.slug,
        appId: row.app_id,
        // Goes through /github/install so the setup redirect carries a state we issued.
        installUrl: `${deps.publicUrl}/github/install`,
      };
    },

    listInstallations: async (teamId) =>
      sql
        .exec<{ installation_id: number; account: string }>(
          "SELECT installation_id, account FROM installations WHERE team_id = ? ORDER BY created_at",
          teamId,
        )
        .toArray()
        .map((r) => ({ installationId: r.installation_id, account: r.account })),

    setGithubPrivateKey: (privateKeyPem) =>
      orThrow(
        Effect.gen(function* () {
          const app = yield* requireGithubApp();
          yield* storeGithubApp({ ...app, privateKeyPem });
        }),
      ),

    rotateGithubWebhookSecret: () =>
      orThrow(
        Effect.gen(function* () {
          const app = yield* requireGithubApp();
          const webhookSecret = randomToken();
          const jwt = yield* appJwt(app.appId, app.privateKeyPem, now());
          yield* updateHookSecret(deps.fetch, jwt, webhookSecret);
          yield* storeGithubApp({ ...app, webhookSecret });
        }),
      ),
  };

  // -------------------------------------------------------------------------
  // /auth flows
  // -------------------------------------------------------------------------

  const auth: DirectoryAuth = {
    resolveSession: ({ sessionToken, teamId }) =>
      Effect.runPromise(resolveSessionEffect(sessionToken, teamId)),

    registerOptions: (input) =>
      toOutcome(
        Effect.gen(function* () {
          let context: ChallengeContext;
          let user: { id: string; name: string };
          let exclude: CredentialDescriptor[] = [];
          if (input.setupToken !== undefined) {
            if (!deps.setupToken)
              return yield* deny(403, "setup is disabled: SETUP_TOKEN is not set");
            const [given, expected] = yield* Effect.all([
              hash(input.setupToken),
              hash(deps.setupToken),
            ]);
            if (!timingSafeEqual(given, expected)) return yield* deny(403, "invalid setup token");
            if (userCount() > 0) return yield* deny(409, "setup is already done");
            if (!input.name) return yield* deny(400, "name is required");
            const handle = toBase64Url(randomBytes(32));
            context = { kind: "setup", name: input.name, handle };
            user = { id: handle, name: input.name };
          } else if (input.inviteToken !== undefined) {
            const inviteHash = yield* hash(input.inviteToken);
            if (!liveInvite(inviteHash)) return yield* deny(404, "invite expired or unknown");
            if (!input.name) return yield* deny(400, "name is required");
            const handle = toBase64Url(randomBytes(32));
            context = { kind: "invite", name: input.name, handle, inviteHash };
            user = { id: handle, name: input.name };
          } else {
            const session = yield* requireSession(input.sessionToken);
            const existing = userById(session.user_id);
            if (!existing) return yield* deny(401, "not signed in");
            context = { kind: "passkey", userId: existing.id };
            user = { id: existing.handle, name: existing.name };
            exclude = credentialsOf(existing.id);
          }
          const { id, challenge } = createChallenge("register", context);
          const publicKey: CreationOptions = {
            challenge,
            rp: { id: rp.rpId, name: "clify" },
            user: { id: user.id, name: user.name, displayName: user.name },
            pubKeyCredParams: [
              { type: "public-key", alg: ES256 },
              { type: "public-key", alg: RS256 },
            ],
            authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
            attestation: "none",
            timeout: CHALLENGE_TTL_MS,
            excludeCredentials: exclude,
          };
          return { challengeId: id, publicKey };
        }),
      ),

    registerVerify: (input) =>
      toOutcome(
        Effect.gen(function* () {
          const { challenge, context } = yield* consumeChallenge(input.challengeId, "register");
          const { credential } = input;
          if (credential.id !== credential.rawId) return yield* deny(400, "credential id mismatch");
          const verified = yield* verifyRegistration({
            clientDataJSON: credential.response.clientDataJSON,
            attestationObject: credential.response.attestationObject,
            expectedChallenge: challenge,
            rp,
          });
          if (verified.credentialId !== credential.id) {
            return yield* deny(400, "credential id does not match authenticator data");
          }
          const known = sql
            .exec("SELECT id FROM credentials WHERE id = ?", verified.credentialId)
            .toArray();
          if (known.length > 0) return yield* deny(409, "this passkey is already registered");
          const transports = credential.response.transports ?? [];
          const passkey = {
            id: verified.credentialId,
            publicKey: verified.publicKey,
            alg: verified.alg,
            signCount: verified.signCount,
          };

          if (context.kind === "passkey") {
            const session = yield* requireSession(input.sessionToken);
            if (session.user_id !== context.userId) return yield* deny(401, "session changed");
            insertCredential(context.userId, passkey, transports);
            return {};
          }
          if (context.kind !== "setup" && context.kind !== "invite") {
            return yield* deny(400, "wrong challenge");
          }

          const codes = Array.from({ length: RECOVERY_CODE_COUNT }, recoveryCode);
          const codeHashes = yield* Effect.all(codes.map((c) => hash(normalizeRecoveryCode(c))));
          const session = yield* newSession();
          const user = { id: randomId("u"), name: context.name, handle: context.handle };

          if (context.kind === "setup") {
            if (userCount() > 0) return yield* deny(409, "setup is already done");
            const teamId = randomId("team");
            // Before the commit: a failed init leaves no half-created owner behind.
            yield* Effect.tryPromise({
              try: () => deps.initTeam({ teamId, name: "Default" }),
              catch: () => deny(503, "could not create the team, try again"),
            });
            yield* Effect.try({
              try: () =>
                storage.transactionSync(() => {
                  if (userCount() > 0) throw new Error("setup is already done");
                  insertUserWithCredential(user, passkey, transports, codeHashes);
                  sql.exec(
                    "INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)",
                    teamId,
                    "Default",
                    now(),
                  );
                  insertMembership(teamId, user.id, "owner");
                  insertSession(user.id, session.hash);
                }),
              catch: () => deny(409, "setup is already done"),
            });
          } else {
            const inviteHash = context.inviteHash;
            yield* Effect.try({
              try: () =>
                storage.transactionSync(() => {
                  const invite = sql
                    .exec<{ team_id: string; role: string; expires_at: number }>(
                      "DELETE FROM invites WHERE hash = ? RETURNING team_id, role, expires_at",
                      inviteHash,
                    )
                    .toArray()[0];
                  if (!invite || invite.expires_at <= now() || !isRole(invite.role)) {
                    throw new Error("invite expired");
                  }
                  insertUserWithCredential(user, passkey, transports, codeHashes);
                  insertMembership(invite.team_id, user.id, invite.role);
                  insertSession(user.id, session.hash);
                }),
              catch: () => deny(404, "invite expired or already used"),
            });
          }
          return { recoveryCodes: codes, sessionToken: session.token };
        }),
      ),

    loginOptions: async () => {
      const { id, challenge } = createChallenge("login", { kind: "login" });
      return { challengeId: id, publicKey: requestOptions(challenge, []) };
    },

    loginVerify: (input) =>
      toOutcome(
        Effect.gen(function* () {
          const { challenge } = yield* consumeChallenge(input.challengeId, "login");
          const user = yield* verifyPasskey(challenge, input.credential);
          const session = yield* newSession();
          insertSession(user.id, session.hash);
          return { sessionToken: session.token };
        }),
      ),

    reauthOptions: ({ sessionToken }) =>
      toOutcome(
        Effect.gen(function* () {
          const session = yield* requireSession(sessionToken);
          const { id, challenge } = createChallenge("reauth", {
            kind: "reauth",
            userId: session.user_id,
            sessionHash: session.hash,
          });
          return {
            challengeId: id,
            publicKey: requestOptions(challenge, credentialsOf(session.user_id)),
          };
        }),
      ),

    reauthVerify: (input) =>
      toOutcome(
        Effect.gen(function* () {
          const { challenge, context } = yield* consumeChallenge(input.challengeId, "reauth");
          const session = yield* requireSession(input.sessionToken);
          if (context.kind !== "reauth" || context.sessionHash !== session.hash) {
            return yield* deny(400, "wrong challenge");
          }
          const user = yield* verifyPasskey(challenge, input.credential);
          if (user.id !== session.user_id) {
            return yield* deny(401, "passkey does not belong to the signed-in user");
          }
          sql.exec(
            "UPDATE sessions SET verified_until = ? WHERE hash = ?",
            now() + REAUTH_TTL_MS,
            session.hash,
          );
          return {};
        }),
      ),

    recover: (code) =>
      toOutcome(
        Effect.gen(function* () {
          const codeHash = yield* hash(normalizeRecoveryCode(code));
          const session = yield* newSession();
          const userId = storage.transactionSync(() => {
            const row = sql
              .exec<{ user_id: string }>(
                "DELETE FROM recovery_codes WHERE hash = ? RETURNING user_id",
                codeHash,
              )
              .toArray()[0];
            if (row) insertSession(row.user_id, session.hash);
            return row?.user_id;
          });
          if (!userId) return yield* deny(401, "invalid recovery code");
          return { sessionToken: session.token };
        }),
      ),

    logout: async (sessionToken) => {
      sql.exec("DELETE FROM sessions WHERE hash = ?", await sha256Hex(sessionToken));
    },

    // -----------------------------------------------------------------------
    // GitHub
    // -----------------------------------------------------------------------

    verifyGithubWebhook: (body, signature) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const row = githubRow();
          if (!row) return false;
          const box = yield* secrets;
          const secret = yield* Effect.promise(() =>
            box.decrypt(row.webhook_secret, SECRET_AAD.webhookSecret),
          );
          return yield* Effect.promise(() => verifyWebhookSignature(secret, body, signature));
        }),
      ),

    recordInstallation: async (installationId, account) => {
      sql.exec(
        `INSERT INTO installations (installation_id, team_id, account, created_at) VALUES (?, NULL, ?, ?)
         ON CONFLICT (installation_id) DO UPDATE SET account = excluded.account`,
        installationId,
        account,
        now(),
      );
    },

    removeInstallation: async (installationId) => {
      sql.exec("DELETE FROM installations WHERE installation_id = ?", installationId);
    },

    githubSetup: ({ userId, teamId }) =>
      toOutcome(
        Effect.gen(function* () {
          if (githubRow()) return yield* deny(409, "the GitHub App is already set up");
          const state = yield* createState("manifest", userId, teamId);
          const name = `clify-${[...randomBytes(4)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
          return { html: manifestFormHtml(deps.publicUrl, name, state) };
        }),
      ),

    githubCallback: ({ userId, code, state }) =>
      toOutcome(
        Effect.gen(function* () {
          yield* consumeState(state, "manifest", userId);
          if (githubRow()) return yield* deny(409, "the GitHub App is already set up");
          const app = yield* exchangeManifestCode(deps.fetch, code);
          yield* storeGithubApp(app);
          return {};
        }),
      ),

    githubInstallStart: ({ userId, teamId }) =>
      toOutcome(
        Effect.gen(function* () {
          const row = githubRow();
          if (!row) return yield* deny(409, "the GitHub App is not set up");
          const state = yield* createState("install", userId, teamId);
          return {
            redirect: `https://github.com/apps/${encodeURIComponent(row.slug)}/installations/new?state=${encodeURIComponent(state)}`,
          };
        }),
      ),

    githubInstalled: ({ userId, installationId, state }) =>
      toOutcome(
        Effect.gen(function* () {
          const { teamId } = yield* consumeState(state, "install", userId);
          const app = yield* requireGithubApp();
          const jwt = yield* appJwt(app.appId, app.privateKeyPem, now());
          const installation = yield* getInstallation(deps.fetch, jwt, installationId);
          yield* linkInstallationRow(teamId, installationId, installation.account);
          return {};
        }),
      ),
  };

  return { ...rpc, ...auth };
};
