import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/lib/crypto.ts";
import {
  PUBLIC_URL,
  SETUP_TOKEN,
  expectOk,
  login,
  makeTestDirectory,
  newAuthenticator,
  register,
  setupOwner,
} from "./directory-fixtures.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const dump = (storage: ReturnType<typeof makeTestDirectory>["storage"]) =>
  JSON.stringify(
    storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map(({ name }) => storage.sql.exec(`SELECT * FROM ${name}`).toArray()),
  );

describe("setup", () => {
  test("first registration with SETUP_TOKEN creates the owner and the Default team", async () => {
    const { directory, teamInits } = makeTestDirectory();
    const owner = await setupOwner(directory);
    expect(owner.recoveryCodes).toHaveLength(10);
    expect(new Set(owner.recoveryCodes).size).toBe(10);
    expect(teamInits).toEqual([{ teamId: owner.teamId, name: "Default" }]);
    const session = await directory.resolveSession({ sessionToken: owner.sessionToken });
    expect(session).toEqual({
      principal: { kind: "user", userId: owner.userId, teamId: owner.teamId, role: "owner" },
      userName: "Ada",
      recentlyVerified: false,
    });
    expect(await directory.teamsOfUser(owner.userId)).toEqual([
      { teamId: owner.teamId, name: "Default", role: "owner" },
    ]);
    expect(await directory.listMembers(owner.teamId)).toMatchObject([
      { userId: owner.userId, name: "Ada", role: "owner" },
    ]);
  });

  test("options follow docs/auth-api.md", async () => {
    const { directory } = makeTestDirectory();
    const options = expectOk(
      await directory.registerOptions({ name: "Ada", setupToken: SETUP_TOKEN }),
    );
    expect(options.publicKey).toMatchObject({
      rp: { id: "clify.example.com", name: "clify" },
      user: { name: "Ada", displayName: "Ada" },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
      attestation: "none",
      timeout: 300000,
      excludeCredentials: [],
    });
  });

  test("rejects a wrong or missing setup token, and a second setup", async () => {
    const { directory } = makeTestDirectory();
    expect(await directory.registerOptions({ name: "Eve", setupToken: "wrong" })).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await directory.registerOptions({ setupToken: SETUP_TOKEN })).toMatchObject({
      ok: false,
      status: 400,
    });
    await setupOwner(directory);
    expect(await directory.registerOptions({ name: "Eve", setupToken: SETUP_TOKEN })).toMatchObject(
      { ok: false, status: 409 },
    );

    const disabled = makeTestDirectory({ setupToken: undefined });
    expect(
      await disabled.directory.registerOptions({ name: "Ada", setupToken: SETUP_TOKEN }),
    ).toMatchObject({ ok: false, status: 403 });
  });

  test("two setups racing: only the first verify wins", async () => {
    const { directory } = makeTestDirectory();
    const a = await newAuthenticator();
    const b = await newAuthenticator();
    const optionsA = expectOk(
      await directory.registerOptions({ name: "A", setupToken: SETUP_TOKEN }),
    );
    const optionsB = expectOk(
      await directory.registerOptions({ name: "B", setupToken: SETUP_TOKEN }),
    );
    const first = await directory.registerVerify({
      challengeId: optionsA.challengeId,
      credential: await a.register(optionsA.publicKey.challenge),
    });
    const second = await directory.registerVerify({
      challengeId: optionsB.challengeId,
      credential: await b.register(optionsB.publicKey.challenge),
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, status: 409 });
  });
});

describe("challenges", () => {
  test("are single use", async () => {
    const { directory } = makeTestDirectory();
    const auth = await newAuthenticator();
    const options = expectOk(
      await directory.registerOptions({ name: "Ada", setupToken: SETUP_TOKEN }),
    );
    const credential = await auth.register(options.publicKey.challenge);
    const bad = { ...credential, response: { ...credential.response, clientDataJSON: "" } };
    expect(
      (await directory.registerVerify({ challengeId: options.challengeId, credential: bad })).ok,
    ).toBe(false);
    expect(
      await directory.registerVerify({ challengeId: options.challengeId, credential }),
    ).toMatchObject({ ok: false, status: 400, error: "challenge expired or unknown, try again" });
  });

  test("expire after 5 minutes", async () => {
    const { directory, clock } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const options = await directory.loginOptions();
    clock.now += 5 * MINUTE + 1;
    const credential = await owner.authenticator.assert(options.publicKey.challenge);
    expect(
      await directory.loginVerify({ challengeId: options.challengeId, credential }),
    ).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  test("of one purpose cannot be used for another", async () => {
    const { directory } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const options = expectOk(await directory.reauthOptions({ sessionToken: owner.sessionToken }));
    const credential = await owner.authenticator.assert(options.publicKey.challenge);
    expect(
      await directory.loginVerify({ challengeId: options.challengeId, credential }),
    ).toMatchObject({
      ok: false,
    });
  });
});

describe("sign in", () => {
  test("passkey login creates a session; replayed counters fail", async () => {
    const { directory } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const outcome = expectOk(await login(directory, owner.authenticator));
    const session = await directory.resolveSession({ sessionToken: outcome.sessionToken });
    expect(session?.principal.userId).toBe(owner.userId);

    const options = await directory.loginOptions();
    const replay = await owner.authenticator.assert(options.publicKey.challenge, {
      signCount: owner.authenticator.state.signCount,
    });
    expect(
      await directory.loginVerify({ challengeId: options.challengeId, credential: replay }),
    ).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  test("unknown passkeys and wrong user handles are rejected", async () => {
    const { directory } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const stranger = await newAuthenticator();
    expect(await login(directory, stranger)).toMatchObject({ ok: false, status: 401 });

    const options = await directory.loginOptions();
    const credential = await owner.authenticator.assert(options.publicKey.challenge, {
      userHandle: "AAAA",
    });
    expect(
      await directory.loginVerify({ challengeId: options.challengeId, credential }),
    ).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  test("sessions expire after 30 days and logout removes them", async () => {
    const { directory, clock } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const second = expectOk(await login(directory, owner.authenticator));
    await directory.logout(second.sessionToken);
    expect(await directory.resolveSession({ sessionToken: second.sessionToken })).toBeNull();
    clock.now += 30 * DAY + 1;
    expect(await directory.resolveSession({ sessionToken: owner.sessionToken })).toBeNull();
    expect(await directory.authenticate({ sessionToken: owner.sessionToken })).toBeNull();
  });

  test("recovery codes are single use and normalized", async () => {
    const { directory, storage } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const code = owner.recoveryCodes[0]!;
    expect(dump(storage)).not.toContain(code);
    const outcome = expectOk(await directory.recover(` ${code.toUpperCase()} `));
    expect(
      (await directory.resolveSession({ sessionToken: outcome.sessionToken }))?.principal.userId,
    ).toBe(owner.userId);
    expect(await directory.recover(code)).toMatchObject({ ok: false, status: 401 });
    expect((await directory.recover(owner.recoveryCodes[1]!)).ok).toBe(true);
  });

  test("session tokens are stored hashed", async () => {
    const { directory, storage } = makeTestDirectory();
    const owner = await setupOwner(directory);
    expect(dump(storage)).not.toContain(owner.sessionToken);
    expect(dump(storage)).toContain(await sha256Hex(owner.sessionToken));
  });
});

describe("re-authentication", () => {
  test("marks the session verified for 5 minutes", async () => {
    const { directory, clock } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const options = expectOk(await directory.reauthOptions({ sessionToken: owner.sessionToken }));
    expect(options.publicKey.allowCredentials).toEqual([
      { type: "public-key", id: owner.authenticator.credentialId, transports: ["internal"] },
    ]);
    const credential = await owner.authenticator.assert(options.publicKey.challenge);
    expect(
      await directory.reauthVerify({
        sessionToken: owner.sessionToken,
        challengeId: options.challengeId,
        credential,
      }),
    ).toEqual({ ok: true });
    expect(
      (await directory.resolveSession({ sessionToken: owner.sessionToken }))?.recentlyVerified,
    ).toBe(true);
    clock.now += 5 * MINUTE + 1;
    expect(
      (await directory.resolveSession({ sessionToken: owner.sessionToken }))?.recentlyVerified,
    ).toBe(false);
  });

  test("only the signed-in user's passkeys count", async () => {
    const { directory } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const invite = await directory.createInvite(owner.teamId, "member");
    const bobAuth = await newAuthenticator();
    expectOk(
      await register(directory, bobAuth, {
        name: "Bob",
        inviteToken: invite.url.split("/invite/")[1]!,
      }),
    );
    const options = expectOk(await directory.reauthOptions({ sessionToken: owner.sessionToken }));
    const credential = await bobAuth.assert(options.publicKey.challenge);
    expect(
      await directory.reauthVerify({
        sessionToken: owner.sessionToken,
        challengeId: options.challengeId,
        credential,
      }),
    ).toMatchObject({ ok: false, status: 401 });
    expect(await directory.reauthOptions({ sessionToken: "nope" })).toMatchObject({
      ok: false,
      status: 401,
    });
  });
});

describe("passkeys", () => {
  test("a signed-in user can add another passkey", async () => {
    const { directory } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const second = await newAuthenticator("RS256");
    const options = expectOk(await directory.registerOptions({ sessionToken: owner.sessionToken }));
    expect(options.publicKey.excludeCredentials.map((c) => c.id)).toEqual([
      owner.authenticator.credentialId,
    ]);
    const credential = await second.register(options.publicKey.challenge);
    expect(
      await directory.registerVerify({
        challengeId: options.challengeId,
        credential,
        sessionToken: owner.sessionToken,
      }),
    ).toEqual({ ok: true });
    expect((await login(directory, second)).ok).toBe(true);
  });

  test("the same passkey cannot be registered twice", async () => {
    const { directory } = makeTestDirectory();
    const owner = await setupOwner(directory);
    expect(
      await register(directory, owner.authenticator, { sessionToken: owner.sessionToken }),
    ).toMatchObject({ ok: false, status: 409 });
  });

  test("adding a passkey requires a session", async () => {
    const { directory } = makeTestDirectory();
    await setupOwner(directory);
    expect(await directory.registerOptions({})).toMatchObject({ ok: false, status: 401 });
  });
});

describe("invites", () => {
  test("registration with an invite adds the membership and burns the invite", async () => {
    const { directory, clock } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const invite = await directory.createInvite(owner.teamId, "member");
    expect(invite.url).toStartWith(`${PUBLIC_URL}/invite/`);
    expect(invite.expiresAt).toBe(clock.now + 7 * DAY);
    const inviteToken = invite.url.split("/invite/")[1]!;
    const bob = expectOk(
      await register(directory, await newAuthenticator(), { name: "Bob", inviteToken }),
    );
    expect(bob.recoveryCodes).toHaveLength(10);
    const session = await directory.resolveSession({ sessionToken: bob.sessionToken! });
    expect(session?.principal).toMatchObject({ teamId: owner.teamId, role: "member" });
    expect((await directory.listMembers(owner.teamId)).map((m) => m.name)).toEqual(["Ada", "Bob"]);
    expect(await directory.registerOptions({ name: "Eve", inviteToken })).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  test("expire after 7 days, also between options and verify", async () => {
    const { directory, clock } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const invite = await directory.createInvite(owner.teamId, "owner");
    const inviteToken = invite.url.split("/invite/")[1]!;
    const auth = await newAuthenticator();
    clock.now += 7 * DAY - 2 * MINUTE;
    const options = expectOk(await directory.registerOptions({ name: "Bob", inviteToken }));
    clock.now += 3 * MINUTE;
    const credential = await auth.register(options.publicKey.challenge);
    expect(
      await directory.registerVerify({ challengeId: options.challengeId, credential }),
    ).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await directory.registerOptions({ name: "Bob", inviteToken })).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  test("the last owner cannot be removed; members can", async () => {
    const { directory } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const invite = await directory.createInvite(owner.teamId, "member");
    const bob = expectOk(
      await register(directory, await newAuthenticator(), {
        name: "Bob",
        inviteToken: invite.url.split("/invite/")[1]!,
      }),
    );
    const bobId = (await directory.resolveSession({ sessionToken: bob.sessionToken! }))!.principal
      .userId;
    await expect(directory.removeMember(owner.teamId, owner.userId)).rejects.toThrow("last owner");
    await directory.removeMember(owner.teamId, bobId);
    expect(await directory.resolveSession({ sessionToken: bob.sessionToken! })).toBeNull();
  });
});

describe("team selection", () => {
  test("clify_team picks a team the user belongs to, else the first", async () => {
    const { directory, storage } = makeTestDirectory();
    const owner = await setupOwner(directory);
    storage.sql.exec("INSERT INTO teams (id, name, created_at) VALUES ('team_2', 'Two', 0)");
    storage.sql.exec(
      "INSERT INTO memberships (team_id, user_id, role, created_at) VALUES ('team_2', ?, 'member', ?)",
      owner.userId,
      Date.now() * 2,
    );
    const pick = async (teamId?: string) =>
      (
        await directory.authenticate({
          sessionToken: owner.sessionToken,
          ...(teamId ? { teamId } : {}),
        })
      )?.teamId;
    expect(await pick()).toBe(owner.teamId);
    expect(await pick("team_2")).toBe("team_2");
    expect(await pick("team_other")).toBe(owner.teamId);
  });
});

describe("API tokens", () => {
  test("authenticate with scopes until revoked or expired", async () => {
    const { directory, clock, storage } = makeTestDirectory();
    const owner = await setupOwner(directory);
    const { id, token } = await directory.createApiToken({
      teamId: owner.teamId,
      name: "ci",
      scopes: ["read", "deploy"],
      expiresInDays: 30,
    });
    expect(token).toStartWith("clify_");
    expect(dump(storage)).not.toContain(token);
    expect(await directory.authenticate({ apiToken: token })).toEqual({
      kind: "token",
      tokenId: id,
      teamId: owner.teamId,
      scopes: ["read", "deploy"],
    });
    const [listed] = await directory.listApiTokens(owner.teamId);
    expect(listed).toMatchObject({
      id,
      name: "ci",
      scopes: ["read", "deploy"],
      lastUsedAt: clock.now,
      expiresAt: clock.now + 30 * DAY,
    });
    clock.now += 30 * DAY;
    expect(await directory.authenticate({ apiToken: token })).toBeNull();

    const forever = await directory.createApiToken({
      teamId: owner.teamId,
      name: "forever",
      scopes: ["read"],
      expiresInDays: null,
    });
    clock.now += 3000 * DAY;
    expect((await directory.authenticate({ apiToken: forever.token }))?.teamId).toBe(owner.teamId);
    await directory.revokeApiToken("team_other", forever.id);
    expect(await directory.authenticate({ apiToken: forever.token })).not.toBeNull();
    await directory.revokeApiToken(owner.teamId, forever.id);
    expect(await directory.authenticate({ apiToken: forever.token })).toBeNull();
    expect(await directory.authenticate({ apiToken: "clify_unknown" })).toBeNull();
  });

  test("validates input", async () => {
    const { directory } = makeTestDirectory();
    const base = { teamId: "t", name: "x", scopes: ["read" as const], expiresInDays: 1 };
    await expect(directory.createApiToken({ ...base, name: " " })).rejects.toThrow();
    await expect(directory.createApiToken({ ...base, scopes: [] })).rejects.toThrow();
    await expect(
      directory.createApiToken({ ...base, scopes: ["admin" as never] }),
    ).rejects.toThrow();
    await expect(directory.createApiToken({ ...base, expiresInDays: 0 })).rejects.toThrow();
  });
});

describe("agents", () => {
  test("enrollment tokens are single use and expire after an hour", async () => {
    const { directory, clock, storage } = makeTestDirectory();
    const enrollment = await directory.createEnrollment("team_1", "srv_1");
    expect(enrollment.expiresAt).toBe(clock.now + 60 * MINUTE);
    const redeemed = await directory.redeemEnrollment(enrollment.token, "host-1");
    expect(redeemed).toMatchObject({ teamId: "team_1", serverId: "srv_1" });
    expect(await directory.redeemEnrollment(enrollment.token, "host-1")).toBeNull();
    expect(dump(storage)).not.toContain(enrollment.token);
    expect(dump(storage)).not.toContain(redeemed!.agentToken);
    expect(await directory.authenticateAgent(redeemed!.agentToken)).toEqual({
      teamId: "team_1",
      serverId: "srv_1",
    });

    const late = await directory.createEnrollment("team_1", "srv_2");
    clock.now += 60 * MINUTE;
    expect(await directory.redeemEnrollment(late.token, "host-2")).toBeNull();
  });

  test("re-enrolling replaces the agent token; revoke invalidates it", async () => {
    const { directory } = makeTestDirectory();
    const first = await directory.redeemEnrollment(
      (await directory.createEnrollment("team_1", "srv_1")).token,
      "h",
    );
    const second = await directory.redeemEnrollment(
      (await directory.createEnrollment("team_1", "srv_1")).token,
      "h",
    );
    expect(await directory.authenticateAgent(first!.agentToken)).toBeNull();
    expect(await directory.authenticateAgent(second!.agentToken)).not.toBeNull();
    const pending = await directory.createEnrollment("team_1", "srv_1");
    await directory.revokeAgent("srv_1");
    expect(await directory.authenticateAgent(second!.agentToken)).toBeNull();
    expect(await directory.redeemEnrollment(pending.token, "h")).toBeNull();
  });
});

describe("domain claims", () => {
  test("hostnames are unique across teams; conflicts claim nothing", async () => {
    const { directory } = makeTestDirectory();
    expect(await directory.claimDomains("a", ["App.example.com", "api.example.com."])).toEqual({
      conflicts: [],
    });
    expect(await directory.claimDomains("a", ["app.example.com"])).toEqual({ conflicts: [] });
    expect(await directory.claimDomains("b", ["api.example.com", "new.example.com"])).toEqual({
      conflicts: ["api.example.com"],
    });
    expect(await directory.claimDomains("c", ["new.example.com"])).toEqual({ conflicts: [] });
    await directory.releaseDomains("b", ["app.example.com"]);
    expect(await directory.claimDomains("b", ["app.example.com"])).toEqual({
      conflicts: ["app.example.com"],
    });
    await directory.releaseDomains("a", ["APP.example.com"]);
    expect(await directory.claimDomains("b", ["app.example.com"])).toEqual({ conflicts: [] });
  });
});
