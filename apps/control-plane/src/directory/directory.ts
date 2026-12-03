/**
 * Directory domain logic: the /auth and /github flows and `DirectoryRpc`, composed from the
 * storage modules next to this file (sessions, identities, teams, domains, agents, API tokens
 * and the GitHub App). Runs inside the DirectoryDO on its SQLite storage; tests run it on
 * bun:sqlite. This file holds orchestration only: no SQL.
 */
import { Effect, Schema } from "effect";
import type {
  DirectoryRpc,
  GithubAppCredentials,
  Principal,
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
import { makeAgents } from "./agents.ts";
import { makeApiTokens } from "./api-tokens.ts";
import { makeDomains } from "./domains.ts";
import { makeGithubApp } from "./github-app.ts";
import { type CredentialDescriptor, type Passkey, makeIdentities } from "./identities.ts";
import { migrations } from "./migrations.ts";
import { CHALLENGE_TTL_MS, type ChallengeContext, type Session, makeSessions } from "./sessions.ts";
import { makeTeams } from "./teams.ts";

export { CHALLENGE_TTL_MS, REAUTH_TTL_MS, SESSION_TTL_MS } from "./sessions.ts";
export { INVITE_TTL_MS } from "./teams.ts";
export { ENROLLMENT_TTL_MS } from "./agents.ts";
export type { CredentialDescriptor } from "./identities.ts";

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
  migrate(storage, migrations);
  const rp: RelyingParty = relyingParty(deps.publicUrl);

  const sessions = makeSessions(storage, now);
  const identities = makeIdentities(storage, now);
  const teams = makeTeams(storage, now);
  const domains = makeDomains(storage, now);
  const agents = makeAgents(storage, now);
  const apiTokens = makeApiTokens(storage, now);
  const github = makeGithubApp(storage, now, deps.secrets);

  const hash = (value: string) => Effect.promise(() => sha256Hex(value));

  // -------------------------------------------------------------------------
  // Shared steps
  // -------------------------------------------------------------------------

  const requireSession = Effect.fnUntraced(function* (sessionToken: string | undefined) {
    const session: Session | undefined = sessionToken
      ? yield* Effect.promise(() => sessions.resolve(sessionToken))
      : undefined;
    if (!session) return yield* deny(401, "not signed in");
    return session;
  });

  /** Single use: the challenge is gone whether or not verification succeeds. */
  const consumeChallenge = Effect.fnUntraced(function* (
    id: string,
    purpose: "register" | "login" | "reauth",
  ) {
    const found = sessions.consumeChallenge(id, purpose);
    if (!found) return yield* deny(400, "challenge expired or unknown, try again");
    return found;
  });

  const mintSession = Effect.promise(() => sessions.mint());

  const verifyPasskey = Effect.fnUntraced(function* (
    challenge: string,
    credential: AssertionCredential,
  ) {
    if (credential.id !== credential.rawId) return yield* deny(400, "credential id mismatch");
    const stored = identities.passkey(credential.id);
    if (!stored) return yield* deny(401, "unknown passkey");
    const { userHandle } = credential.response;
    if (userHandle && userHandle !== stored.user.handle) {
      return yield* deny(401, "passkey does not belong to this user");
    }
    const verified = yield* verifyAssertion({
      clientDataJSON: credential.response.clientDataJSON,
      authenticatorData: credential.response.authenticatorData,
      signature: credential.response.signature,
      expectedChallenge: challenge,
      rp,
      publicKey: stored.publicKey,
      storedSignCount: stored.signCount,
    });
    identities.recordPasskeyUse(credential.id, verified.signCount);
    return stored.user;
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

  const resolveSessionEffect = Effect.fnUntraced(function* (
    sessionToken: string,
    teamId: string | undefined,
  ) {
    const session = yield* Effect.promise(() => sessions.resolve(sessionToken));
    if (!session) return null;
    const user = identities.user(session.userId);
    if (!user) return null;
    const memberships = teams.ofUser(user.id);
    const team = memberships.find((m) => m.teamId === teamId) ?? memberships[0];
    if (!team) return null;
    const info: SessionInfo = {
      principal: { kind: "user", userId: user.id, teamId: team.teamId, role: team.role },
      userName: user.name,
      recentlyVerified: session.recentlyVerified,
    };
    return info;
  });

  const requireGithubApp = Effect.fnUntraced(function* () {
    const app = yield* Effect.promise(() => github.credentials());
    if (!app) return yield* deny(409, "the GitHub App is not set up");
    return app;
  });

  const saveGithubApp = Effect.fnUntraced(function* (app: GithubAppCredentials) {
    yield* importPrivateKey(app.privateKeyPem);
    yield* Effect.promise(() => github.save(app));
  });

  const consumeState = Effect.fnUntraced(function* (
    state: string,
    purpose: "manifest" | "install",
    userId: string,
  ) {
    const found = yield* Effect.promise(() => github.consumeState(state, purpose, userId));
    if (!found) return yield* deny(400, "invalid or expired state, start again");
    return found;
  });

  const linkInstallation = Effect.fnUntraced(function* (
    teamId: string,
    installationId: number,
    account: string | null,
  ) {
    if (!github.link(teamId, installationId, account)) {
      return yield* deny(409, "this installation is linked to another team");
    }
  });

  // -------------------------------------------------------------------------
  // DirectoryRpc
  // -------------------------------------------------------------------------

  const rpc: DirectoryRpc = {
    authenticate: async (input) => {
      if (input.apiToken) return apiTokens.authenticate(input.apiToken);
      if (input.sessionToken) {
        const info = await Effect.runPromise(
          resolveSessionEffect(input.sessionToken, input.teamId),
        );
        return info?.principal ?? null;
      }
      return null;
    },

    teamsOfUser: async (userId) => teams.ofUser(userId),

    teamForInstallation: async (installationId) => github.teamForInstallation(installationId),

    linkInstallation: (teamId, installationId) =>
      orThrow(linkInstallation(teamId, installationId, null)),

    githubApp: () => github.credentials(),

    authenticateAgent: (agentToken) => agents.authenticate(agentToken),
    createEnrollment: (teamId, serverId) => agents.enroll(teamId, serverId),
    redeemEnrollment: (token, hostname) => agents.redeem(token, hostname),
    revokeAgent: async (serverId) => agents.revoke(serverId),

    claimDomains: async (teamId, hostnames) => domains.claim(teamId, hostnames),
    releaseDomains: async (teamId, hostnames) => domains.release(teamId, hostnames),

    listMembers: async (teamId) => teams.members(teamId),

    createInvite: async (teamId, role) => {
      const { token, expiresAt } = await teams.issueInvite(teamId, role);
      return { url: `${deps.publicUrl}/invite/${token}`, expiresAt };
    },

    removeMember: async (teamId, userId) => teams.removeMember(teamId, userId),

    listApiTokens: async (teamId) => apiTokens.list(teamId),
    createApiToken: (input) => apiTokens.issue(input),
    revokeApiToken: async (teamId, tokenId) => apiTokens.revoke(teamId, tokenId),

    githubAppStatus: async () => {
      const app = github.summary();
      if (!app) return { configured: false };
      return {
        configured: true,
        slug: app.slug,
        appId: app.appId,
        // Goes through /github/install so the setup redirect carries a state we issued.
        installUrl: `${deps.publicUrl}/github/install`,
      };
    },

    listInstallations: async (teamId) => github.installationsOf(teamId),

    setGithubPrivateKey: (privateKeyPem) =>
      orThrow(
        Effect.gen(function* () {
          const app = yield* requireGithubApp();
          yield* saveGithubApp({ ...app, privateKeyPem });
        }),
      ),

    rotateGithubWebhookSecret: () =>
      orThrow(
        Effect.gen(function* () {
          const app = yield* requireGithubApp();
          const webhookSecret = randomToken();
          const jwt = yield* appJwt(app.appId, app.privateKeyPem, now());
          yield* updateHookSecret(deps.fetch, jwt, webhookSecret);
          yield* saveGithubApp({ ...app, webhookSecret });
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
            if (identities.hasUsers()) return yield* deny(409, "setup is already done");
            if (!input.name) return yield* deny(400, "name is required");
            const handle = toBase64Url(randomBytes(32));
            context = { kind: "setup", name: input.name, handle };
            user = { id: handle, name: input.name };
          } else if (input.inviteToken !== undefined) {
            const inviteToken = input.inviteToken;
            const inviteHash = yield* Effect.promise(() => teams.checkInvite(inviteToken));
            if (!inviteHash) return yield* deny(404, "invite expired or unknown");
            if (!input.name) return yield* deny(400, "name is required");
            const handle = toBase64Url(randomBytes(32));
            context = { kind: "invite", name: input.name, handle, inviteHash };
            user = { id: handle, name: input.name };
          } else {
            const session = yield* requireSession(input.sessionToken);
            const existing = identities.user(session.userId);
            if (!existing) return yield* deny(401, "not signed in");
            context = { kind: "passkey", userId: existing.id };
            user = { id: existing.handle, name: existing.name };
            exclude = identities.passkeysOf(existing.id);
          }
          const { id, challenge } = sessions.issueChallenge("register", context);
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
          if (identities.isRegistered(verified.credentialId)) {
            return yield* deny(409, "this passkey is already registered");
          }
          const passkey: Passkey = {
            id: verified.credentialId,
            publicKey: verified.publicKey,
            alg: verified.alg,
            signCount: verified.signCount,
            transports: credential.response.transports ?? [],
          };

          if (context.kind === "passkey") {
            const session = yield* requireSession(input.sessionToken);
            if (session.userId !== context.userId) return yield* deny(401, "session changed");
            identities.addPasskey(context.userId, passkey);
            return {};
          }
          if (context.kind !== "setup" && context.kind !== "invite") {
            return yield* deny(400, "wrong challenge");
          }

          const user = yield* Effect.promise(() =>
            identities.newUser({ name: context.name, handle: context.handle }),
          );
          const session = yield* mintSession;

          if (context.kind === "setup") {
            if (identities.hasUsers()) return yield* deny(409, "setup is already done");
            const teamId = randomId("team");
            // Before the commit: a failed init leaves no half-created owner behind.
            yield* Effect.tryPromise({
              try: () => deps.initTeam({ teamId, name: "Default" }),
              catch: () => deny(503, "could not create the team, try again"),
            });
            yield* Effect.try({
              try: () =>
                storage.transactionSync(() => {
                  if (identities.hasUsers()) throw new Error("setup is already done");
                  user.insert(passkey);
                  teams.create({ id: teamId, name: "Default", ownerId: user.id });
                  session.open(user.id);
                }),
              catch: () => deny(409, "setup is already done"),
            });
          } else {
            const inviteHash = context.inviteHash;
            yield* Effect.try({
              try: () =>
                storage.transactionSync(() => {
                  if (!teams.redeemInvite(inviteHash, user.id)) throw new Error("invite expired");
                  user.insert(passkey);
                  session.open(user.id);
                }),
              catch: () => deny(404, "invite expired or already used"),
            });
          }
          return { recoveryCodes: user.recoveryCodes, sessionToken: session.token };
        }),
      ),

    loginOptions: async () => {
      const { id, challenge } = sessions.issueChallenge("login", { kind: "login" });
      return { challengeId: id, publicKey: requestOptions(challenge, []) };
    },

    loginVerify: (input) =>
      toOutcome(
        Effect.gen(function* () {
          const { challenge } = yield* consumeChallenge(input.challengeId, "login");
          const user = yield* verifyPasskey(challenge, input.credential);
          const session = yield* mintSession;
          session.open(user.id);
          return { sessionToken: session.token };
        }),
      ),

    reauthOptions: ({ sessionToken }) =>
      toOutcome(
        Effect.gen(function* () {
          const session = yield* requireSession(sessionToken);
          const { id, challenge } = sessions.issueChallenge("reauth", {
            kind: "reauth",
            userId: session.userId,
            sessionHash: session.id,
          });
          return {
            challengeId: id,
            publicKey: requestOptions(challenge, identities.passkeysOf(session.userId)),
          };
        }),
      ),

    reauthVerify: (input) =>
      toOutcome(
        Effect.gen(function* () {
          const { challenge, context } = yield* consumeChallenge(input.challengeId, "reauth");
          const session = yield* requireSession(input.sessionToken);
          if (context.kind !== "reauth" || context.sessionHash !== session.id) {
            return yield* deny(400, "wrong challenge");
          }
          const user = yield* verifyPasskey(challenge, input.credential);
          if (user.id !== session.userId) {
            return yield* deny(401, "passkey does not belong to the signed-in user");
          }
          sessions.markVerified(session.id);
          return {};
        }),
      ),

    recover: (code) =>
      toOutcome(
        Effect.gen(function* () {
          const session = yield* mintSession;
          const userId = yield* Effect.promise(() =>
            identities.redeemRecoveryCode(code, session.open),
          );
          if (!userId) return yield* deny(401, "invalid recovery code");
          return { sessionToken: session.token };
        }),
      ),

    logout: (sessionToken) => sessions.revoke(sessionToken),

    // -----------------------------------------------------------------------
    // GitHub
    // -----------------------------------------------------------------------

    verifyGithubWebhook: (body, signature) => github.verifyWebhook(body, signature),

    recordInstallation: async (installationId, account) => github.record(installationId, account),

    removeInstallation: async (installationId) => github.remove(installationId),

    githubSetup: ({ userId, teamId }) =>
      toOutcome(
        Effect.gen(function* () {
          if (github.summary()) return yield* deny(409, "the GitHub App is already set up");
          const state = yield* Effect.promise(() => github.issueState("manifest", userId, teamId));
          const name = `clify-${[...randomBytes(4)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
          return { html: manifestFormHtml(deps.publicUrl, name, state) };
        }),
      ),

    githubCallback: ({ userId, code, state }) =>
      toOutcome(
        Effect.gen(function* () {
          yield* consumeState(state, "manifest", userId);
          if (github.summary()) return yield* deny(409, "the GitHub App is already set up");
          const app = yield* exchangeManifestCode(deps.fetch, code);
          yield* saveGithubApp(app);
          return {};
        }),
      ),

    githubInstallStart: ({ userId, teamId }) =>
      toOutcome(
        Effect.gen(function* () {
          const app = github.summary();
          if (!app) return yield* deny(409, "the GitHub App is not set up");
          const state = yield* Effect.promise(() => github.issueState("install", userId, teamId));
          return {
            redirect: `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new?state=${encodeURIComponent(state)}`,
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
          yield* linkInstallation(teamId, installationId, installation.account);
          return {};
        }),
      ),
  };

  return { ...rpc, ...auth };
};
