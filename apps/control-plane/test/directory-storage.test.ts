/** The Directory's storage modules, each tested through its own interface on bun:sqlite. */
import { describe, expect, test } from "bun:test";
import { makeAgents } from "../src/directory/agents.ts";
import { API_TOKEN_TOUCH_MS, makeApiTokens } from "../src/directory/api-tokens.ts";
import { makeDomains } from "../src/directory/domains.ts";
import { STATE_TTL_MS, makeGithubApp } from "../src/directory/github-app.ts";
import { type Passkey, makeIdentities } from "../src/directory/identities.ts";
import { migrations } from "../src/directory/migrations.ts";
import {
  CHALLENGE_TTL_MS,
  REAUTH_TTL_MS,
  SESSION_TTL_MS,
  makeSessions,
} from "../src/directory/sessions.ts";
import { INVITE_TTL_MS, makeTeams } from "../src/directory/teams.ts";
import { hmacSha256Hex, secretBox } from "../src/lib/crypto.ts";
import { migrate } from "../src/lib/sql.ts";
import { memoryStorage } from "./sqlite.ts";

const MASTER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));

const fixture = () => {
  const storage = memoryStorage();
  migrate(storage, migrations);
  const clock = { now: Date.UTC(2026, 10, 28) };
  const now = () => clock.now;
  const dump = () =>
    JSON.stringify(
      storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map(({ name }) => storage.sql.exec(`SELECT * FROM ${name}`).toArray()),
    );
  return { storage, clock, now, dump };
};

const passkey = (id: string, transports: string[] = []): Passkey => ({
  id,
  publicKey: "cose",
  alg: -7,
  signCount: 0,
  transports,
});

describe("sessions", () => {
  test("open, resolve, expire after SESSION_TTL_MS; only the hash is stored", async () => {
    const { storage, clock, now, dump } = fixture();
    const sessions = makeSessions(storage, now);
    const session = await sessions.mint();
    expect(await sessions.resolve(session.token)).toBeUndefined();
    session.open("u_1");
    expect(await sessions.resolve(session.token)).toMatchObject({
      userId: "u_1",
      recentlyVerified: false,
    });
    expect(dump()).not.toContain(session.token);
    clock.now += SESSION_TTL_MS - 1;
    expect(await sessions.resolve(session.token)).toBeDefined();
    clock.now += 1;
    expect(await sessions.resolve(session.token)).toBeUndefined();
  });

  test("open joins the caller's transaction", async () => {
    const { storage, now } = fixture();
    const sessions = makeSessions(storage, now);
    const session = await sessions.mint();
    expect(() =>
      storage.transactionSync(() => {
        session.open("u_1");
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(await sessions.resolve(session.token)).toBeUndefined();
  });

  test("markVerified lasts REAUTH_TTL_MS; revoke ends the session", async () => {
    const { storage, clock, now } = fixture();
    const sessions = makeSessions(storage, now);
    const session = await sessions.mint();
    session.open("u_1");
    const { id } = (await sessions.resolve(session.token))!;
    sessions.markVerified(id);
    expect((await sessions.resolve(session.token))?.recentlyVerified).toBe(true);
    clock.now += REAUTH_TTL_MS;
    expect((await sessions.resolve(session.token))?.recentlyVerified).toBe(false);
    await sessions.revoke(session.token);
    expect(await sessions.resolve(session.token)).toBeUndefined();
  });

  test("challenges are single use, expire, and are burnt by a wrong purpose", () => {
    const { storage, clock, now } = fixture();
    const sessions = makeSessions(storage, now);
    const login = sessions.issueChallenge("login", { kind: "login" });
    expect(sessions.consumeChallenge(login.id, "login")).toEqual({
      challenge: login.challenge,
      context: { kind: "login" },
    });
    expect(sessions.consumeChallenge(login.id, "login")).toBeUndefined();

    const reauth = sessions.issueChallenge("reauth", {
      kind: "reauth",
      userId: "u_1",
      sessionHash: "h",
    });
    expect(sessions.consumeChallenge(reauth.id, "login")).toBeUndefined();
    expect(sessions.consumeChallenge(reauth.id, "reauth")).toBeUndefined();

    const late = sessions.issueChallenge("login", { kind: "login" });
    clock.now += CHALLENGE_TTL_MS;
    expect(sessions.consumeChallenge(late.id, "login")).toBeUndefined();
    expect(sessions.consumeChallenge("ch_unknown", "login")).toBeUndefined();
  });
});

describe("identities", () => {
  test("newUser inserts the user, the passkey and hashed recovery codes", async () => {
    const { storage, now, dump } = fixture();
    const identities = makeIdentities(storage, now);
    expect(identities.hasUsers()).toBe(false);
    const user = await identities.newUser({ name: "Ada", handle: "handle-a" });
    expect(user.recoveryCodes).toHaveLength(10);
    expect(new Set(user.recoveryCodes).size).toBe(10);
    expect(identities.user(user.id)).toBeUndefined();
    user.insert(passkey("cred-a", ["internal"]));
    expect(identities.hasUsers()).toBe(true);
    expect(identities.user(user.id)).toEqual({ id: user.id, name: "Ada", handle: "handle-a" });
    for (const code of user.recoveryCodes) expect(dump()).not.toContain(code);

    identities.addPasskey(user.id, passkey("cred-b"));
    expect(identities.passkeysOf(user.id)).toEqual([
      { type: "public-key", id: "cred-a", transports: ["internal"] },
      { type: "public-key", id: "cred-b" },
    ]);
    expect(identities.isRegistered("cred-b")).toBe(true);
    expect(identities.isRegistered("cred-c")).toBe(false);
  });

  test("passkey lookup and sign count", async () => {
    const { storage, now } = fixture();
    const identities = makeIdentities(storage, now);
    const user = await identities.newUser({ name: "Ada", handle: "h" });
    user.insert(passkey("cred-a"));
    expect(identities.passkey("cred-a")).toEqual({
      user: { id: user.id, name: "Ada", handle: "h" },
      publicKey: "cose",
      signCount: 0,
    });
    identities.recordPasskeyUse("cred-a", 7);
    expect(identities.passkey("cred-a")?.signCount).toBe(7);
    expect(identities.passkey("cred-x")).toBeUndefined();
  });

  test("recovery codes are normalized, single use, and roll back with the callback", async () => {
    const { storage, now } = fixture();
    const identities = makeIdentities(storage, now);
    const user = await identities.newUser({ name: "Ada", handle: "h" });
    user.insert(passkey("cred-a"));
    const [first, second] = user.recoveryCodes as [string, string];

    await expect(
      identities.redeemRecoveryCode(first, () => {
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    const redeemed: string[] = [];
    const onRedeemed = (userId: string) => void redeemed.push(userId);
    expect(await identities.redeemRecoveryCode(` ${first.toUpperCase()} `, onRedeemed)).toBe(
      user.id,
    );
    expect(await identities.redeemRecoveryCode(first, onRedeemed)).toBeUndefined();
    expect(await identities.redeemRecoveryCode(second.replace("-", ""), onRedeemed)).toBe(user.id);
    expect(redeemed).toEqual([user.id, user.id]);
  });
});

describe("teams", () => {
  test("invites expire, are single use and add the membership", async () => {
    const { storage, clock, now, dump } = fixture();
    const identities = makeIdentities(storage, now);
    const teams = makeTeams(storage, now);
    const ada = await identities.newUser({ name: "Ada", handle: "a" });
    ada.insert(passkey("a"));
    teams.create({ id: "team_1", name: "One", ownerId: ada.id });

    const invite = await teams.issueInvite("team_1", "member");
    expect(invite.expiresAt).toBe(clock.now + INVITE_TTL_MS);
    expect(dump()).not.toContain(invite.token);
    const key = (await teams.checkInvite(invite.token))!;
    expect(key).toBeDefined();
    expect(teams.redeemInvite(key, "u_bob")).toEqual({ teamId: "team_1", role: "member" });
    expect(teams.redeemInvite(key, "u_eve")).toBeUndefined();
    expect(await teams.checkInvite(invite.token)).toBeUndefined();
    expect(teams.ofUser("u_bob")).toEqual([{ teamId: "team_1", name: "One", role: "member" }]);

    const late = await teams.issueInvite("team_1", "owner");
    const lateKey = (await teams.checkInvite(late.token))!;
    clock.now += INVITE_TTL_MS;
    expect(await teams.checkInvite(late.token)).toBeUndefined();
    expect(teams.redeemInvite(lateKey, "u_eve")).toBeUndefined();
    expect(teams.ofUser("u_eve")).toEqual([]);
  });

  test("a team keeps its last owner", async () => {
    const { storage, now } = fixture();
    const identities = makeIdentities(storage, now);
    const teams = makeTeams(storage, now);
    const ada = await identities.newUser({ name: "Ada", handle: "a" });
    ada.insert(passkey("a"));
    teams.create({ id: "team_1", name: "One", ownerId: ada.id });
    expect(teams.members("team_1")).toMatchObject([{ userId: ada.id, name: "Ada", role: "owner" }]);
    expect(() => teams.removeMember("team_1", ada.id)).toThrow("last owner");
    expect(teams.members("team_1")).toHaveLength(1);
  });
});

describe("domains", () => {
  test("normalizes hostnames and claims all or nothing", () => {
    const { storage, now } = fixture();
    const domains = makeDomains(storage, now);
    expect(domains.claim("a", ["App.example.com."])).toEqual({ conflicts: [] });
    expect(domains.claim("b", ["new.example.com", "app.example.com"])).toEqual({
      conflicts: ["app.example.com"],
    });
    expect(domains.claim("c", ["new.example.com"])).toEqual({ conflicts: [] });
    domains.release("a", [" APP.example.com "]);
    expect(domains.claim("b", ["app.example.com"])).toEqual({ conflicts: [] });
  });
});

describe("agents", () => {
  test("enrollments are single use and expire; agent tokens are hashed", async () => {
    const { storage, clock, now, dump } = fixture();
    const agents = makeAgents(storage, now);
    const enrollment = await agents.enroll("team_1", "srv_1");
    const redeemed = (await agents.redeem(enrollment.token, "host"))!;
    expect(redeemed).toMatchObject({ teamId: "team_1", serverId: "srv_1" });
    expect(await agents.redeem(enrollment.token, "host")).toBeNull();
    expect(dump()).not.toContain(redeemed.agentToken);
    expect(await agents.authenticate(redeemed.agentToken)).toEqual({
      teamId: "team_1",
      serverId: "srv_1",
    });

    const late = await agents.enroll("team_1", "srv_2");
    clock.now = late.expiresAt;
    expect(await agents.redeem(late.token, "host")).toBeNull();

    agents.revoke("srv_1");
    expect(await agents.authenticate(redeemed.agentToken)).toBeNull();
  });
});

describe("API tokens", () => {
  test("last use is written at most once per API_TOKEN_TOUCH_MS", async () => {
    const { storage, clock, now } = fixture();
    const tokens = makeApiTokens(storage, now);
    const { token } = await tokens.issue({
      teamId: "team_1",
      name: "ci",
      scopes: ["read"],
      expiresInDays: null,
    });
    expect(tokens.list("team_1")[0]?.lastUsedAt).toBeUndefined();
    const start = clock.now;
    await tokens.authenticate(token);
    expect(tokens.list("team_1")[0]?.lastUsedAt).toBe(start);
    clock.now += API_TOKEN_TOUCH_MS;
    await tokens.authenticate(token);
    expect(tokens.list("team_1")[0]?.lastUsedAt).toBe(start);
    clock.now += 1;
    await tokens.authenticate(token);
    expect(tokens.list("team_1")[0]?.lastUsedAt).toBe(clock.now);
  });

  test("expired tokens neither authenticate nor record use", async () => {
    const { storage, clock, now } = fixture();
    const tokens = makeApiTokens(storage, now);
    const { token } = await tokens.issue({
      teamId: "team_1",
      name: " ci ",
      scopes: ["read", "read", "deploy"],
      expiresInDays: 1,
    });
    expect(tokens.list("team_1")[0]).toMatchObject({ name: "ci", scopes: ["read", "deploy"] });
    clock.now = tokens.list("team_1")[0]!.expiresAt!;
    expect(await tokens.authenticate(token)).toBeNull();
    expect(tokens.list("team_1")[0]?.lastUsedAt).toBeUndefined();
  });
});

describe("GitHub App", () => {
  const app = { appId: 9, slug: "clify-abcd", privateKeyPem: "PEM", webhookSecret: "hook" };

  test("credentials are encrypted at rest; webhooks verify against the stored secret", async () => {
    const { storage, now, dump } = fixture();
    const github = makeGithubApp(storage, now, () => secretBox(MASTER_KEY));
    expect(github.summary()).toBeUndefined();
    expect(await github.credentials()).toBeNull();
    expect(await github.verifyWebhook("{}", "sha256=00")).toBe(false);
    await github.save(app);
    expect(dump()).not.toContain("PEM");
    expect(github.summary()).toEqual({ appId: 9, slug: "clify-abcd" });
    expect(await github.credentials()).toEqual(app);
    const signature = `sha256=${await hmacSha256Hex("hook", "{}")}`;
    expect(await github.verifyWebhook("{}", signature)).toBe(true);
    expect(await github.verifyWebhook("{ }", signature)).toBe(false);
  });

  test("states are single use, bound to purpose and user, and expire", async () => {
    const { storage, clock, now, dump } = fixture();
    const github = makeGithubApp(storage, now, () => secretBox(MASTER_KEY));
    const state = await github.issueState("install", "u_1", "team_1");
    expect(dump()).not.toContain(state);
    expect(await github.consumeState(state, "install", "u_1")).toEqual({ teamId: "team_1" });
    expect(await github.consumeState(state, "install", "u_1")).toBeUndefined();

    const stolen = await github.issueState("install", "u_1", "team_1");
    expect(await github.consumeState(stolen, "install", "u_2")).toBeUndefined();
    expect(await github.consumeState(stolen, "install", "u_1")).toBeUndefined();

    const manifest = await github.issueState("manifest", "u_1", "team_1");
    expect(await github.consumeState(manifest, "install", "u_1")).toBeUndefined();

    const late = await github.issueState("install", "u_1", "team_1");
    clock.now += STATE_TTL_MS;
    expect(await github.consumeState(late, "install", "u_1")).toBeUndefined();
  });

  test("an installation links to one team; webhooks keep the link", () => {
    const { storage, now } = fixture();
    const github = makeGithubApp(storage, now, () => secretBox(MASTER_KEY));
    expect(github.link("team_a", 7, null)).toBe(true);
    expect(github.installationsOf("team_a")).toEqual([{ installationId: 7, account: "" }]);
    github.record(7, "acme");
    expect(github.link("team_b", 7, "evil")).toBe(false);
    expect(github.teamForInstallation(7)).toBe("team_a");
    expect(github.installationsOf("team_a")).toEqual([{ installationId: 7, account: "acme" }]);
    expect(github.link("team_a", 7, null)).toBe(true);
    expect(github.installationsOf("team_a")).toEqual([{ installationId: 7, account: "acme" }]);
    github.remove(7);
    expect(github.teamForInstallation(7)).toBeNull();
  });
});
