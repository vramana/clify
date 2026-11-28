import { type Directory, makeDirectory } from "../src/directory/directory.ts";
import { secretBox } from "../src/lib/crypto.ts";
import { type Authenticator, makeAuthenticator } from "./auth-fixtures.ts";
import { fakeFetch } from "./github-fixtures.ts";
import { memoryStorage } from "./sqlite.ts";

export const PUBLIC_URL = "https://clify.example.com";
export const SETUP_TOKEN = "setup-secret";
const MASTER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(3)));

export const makeTestDirectory = (
  options: { setupToken?: string | undefined; fetch?: ReturnType<typeof fakeFetch>["fetch"] } = {},
) => {
  const storage = memoryStorage();
  const clock = { now: Date.UTC(2026, 10, 28) };
  const teamInits: Array<{ teamId: string; name: string }> = [];
  const directory = makeDirectory({
    storage,
    secrets: () => secretBox(MASTER_KEY),
    publicUrl: PUBLIC_URL,
    setupToken: "setupToken" in options ? options.setupToken : SETUP_TOKEN,
    now: () => clock.now,
    fetch: options.fetch ?? fakeFetch({}).fetch,
    initTeam: async (input) => {
      teamInits.push(input);
    },
  });
  return { directory, storage, clock, teamInits };
};

export const newAuthenticator = (alg: "ES256" | "RS256" = "ES256") =>
  makeAuthenticator({ alg, rpId: new URL(PUBLIC_URL).hostname, origin: PUBLIC_URL });

const expectOk = <T extends { ok: boolean }>(outcome: T): Extract<T, { ok: true }> => {
  if (!outcome.ok) throw new Error(`unexpected failure: ${JSON.stringify(outcome)}`);
  return outcome as Extract<T, { ok: true }>;
};

export const register = async (
  directory: Directory,
  authenticator: Authenticator,
  input: Parameters<Directory["registerOptions"]>[0],
) => {
  const options = expectOk(await directory.registerOptions(input));
  const credential = await authenticator.register(options.publicKey.challenge);
  return directory.registerVerify({
    challengeId: options.challengeId,
    credential,
    ...(input.sessionToken ? { sessionToken: input.sessionToken } : {}),
  });
};

/** Runs the first-owner setup and returns the owner's session. */
export const setupOwner = async (directory: Directory, name = "Ada") => {
  const authenticator = await newAuthenticator();
  const outcome = expectOk(
    await register(directory, authenticator, { name, setupToken: SETUP_TOKEN }),
  );
  const session = await directory.resolveSession({ sessionToken: outcome.sessionToken! });
  return {
    authenticator,
    sessionToken: outcome.sessionToken!,
    recoveryCodes: outcome.recoveryCodes!,
    userId: session!.principal.userId,
    teamId: session!.principal.teamId,
  };
};

export const login = async (directory: Directory, authenticator: Authenticator) => {
  const options = await directory.loginOptions();
  const credential = await authenticator.assert(options.publicKey.challenge);
  return directory.loginVerify({ challengeId: options.challengeId, credential });
};

export { expectOk };
