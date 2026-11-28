import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { CborError, decodeCbor, decodeCborItem } from "../src/auth/cbor.ts";
import { clearSessionCookie, readCookie, sessionCookie } from "../src/auth/cookies.ts";
import {
  type RelyingParty,
  WebAuthnError,
  coseToJwk,
  derToRawSignature,
  parseAuthenticatorData,
  relyingParty,
  verifyAssertion,
  verifyRegistration,
} from "../src/auth/webauthn.ts";
import { fromBase64Url, randomToken, toBase64Url } from "../src/lib/crypto.ts";
import { encodeCbor, makeAuthenticator, rawToDer } from "./auth-fixtures.ts";

const rp: RelyingParty = relyingParty("https://clify.example.com");

const failure = async (effect: Effect.Effect<unknown, WebAuthnError>) =>
  (await Effect.runPromise(Effect.flip(effect))).message;

describe("cbor", () => {
  test("decodes the types WebAuthn uses", () => {
    const bytes = encodeCbor(
      new Map<number | string, never>([
        [1, 2 as never],
        [-7, "x" as never],
        ["k", Uint8Array.of(1, 2, 3) as never],
        ["a", [1, -300, 70000] as never],
      ]),
    );
    const value = decodeCbor(bytes) as Map<number | string, unknown>;
    expect(value.get(1)).toBe(2);
    expect(value.get(-7)).toBe("x");
    expect(value.get("k")).toEqual(Uint8Array.of(1, 2, 3));
    expect(value.get("a")).toEqual([1, -300, 70000]);
  });

  test("reports the end offset of an item", () => {
    const bytes = Uint8Array.of(...encodeCbor("hi"), 0xff);
    expect(decodeCborItem(bytes)).toEqual({ value: "hi", end: 3 });
    expect(() => decodeCbor(bytes)).toThrow(CborError);
  });

  test("rejects truncated input, indefinite lengths and tags", () => {
    expect(() => decodeCbor(Uint8Array.of(0x43, 1, 2))).toThrow("unexpected end");
    expect(() => decodeCbor(Uint8Array.of(0x5f))).toThrow(CborError);
    expect(() => decodeCbor(Uint8Array.of(0xc0, 0x01))).toThrow("major type 6");
    expect(() => decodeCbor(Uint8Array.of(0xa2, 0x01, 0x01, 0x01, 0x02))).toThrow("duplicate");
  });

  test("bounds nesting", () => {
    expect(() => decodeCbor(Uint8Array.from({ length: 40 }, () => 0x81))).toThrow("deep");
  });
});

describe("DER signatures", () => {
  test("round-trips r||s with leading zero padding", () => {
    const raw = new Uint8Array(64);
    raw[0] = 0x80;
    raw[31] = 7;
    raw[33] = 0x01;
    raw[63] = 9;
    expect(derToRawSignature(rawToDer(raw))).toEqual(raw);
  });

  test("rejects garbage", () => {
    expect(() => derToRawSignature(Uint8Array.of(0x31, 0x00))).toThrow();
    expect(() => derToRawSignature(Uint8Array.of(0x30, 0x03, 0x02, 0x01))).toThrow();
  });
});

describe("authenticator data", () => {
  test("parses flags, counter and attested credential", async () => {
    const auth = await makeAuthenticator(rp);
    const credential = await auth.register("abc");
    const attestation = decodeCbor(fromBase64Url(credential.response.attestationObject)) as Map<
      string,
      Uint8Array
    >;
    const data = parseAuthenticatorData(attestation.get("authData")!);
    expect(data.userPresent).toBe(true);
    expect(data.userVerified).toBe(true);
    expect(data.signCount).toBe(0);
    expect(toBase64Url(data.attested!.credentialId as Uint8Array<ArrayBuffer>)).toBe(
      auth.credentialId,
    );
    expect(coseToJwk(data.attested!.publicKey).alg).toBe(-7);
  });

  test("rejects short and trailing data", () => {
    expect(() => parseAuthenticatorData(new Uint8Array(36))).toThrow("too short");
    expect(() => parseAuthenticatorData(new Uint8Array(38))).toThrow("trailing");
  });
});

for (const alg of ["ES256", "RS256"] as const) {
  describe(`WebAuthn ${alg}`, () => {
    test("registers and asserts", async () => {
      const auth = await makeAuthenticator({ ...rp, alg });
      const challenge = randomToken();
      const credential = await auth.register(challenge);
      const registered = await Effect.runPromise(
        verifyRegistration({
          clientDataJSON: credential.response.clientDataJSON,
          attestationObject: credential.response.attestationObject,
          expectedChallenge: challenge,
          rp,
        }),
      );
      expect(registered.credentialId).toBe(auth.credentialId);
      expect(registered.alg).toBe(alg === "ES256" ? -7 : -257);

      const loginChallenge = randomToken();
      const assertion = await auth.assert(loginChallenge);
      const verified = await Effect.runPromise(
        verifyAssertion({
          ...assertion.response,
          expectedChallenge: loginChallenge,
          rp,
          publicKey: registered.publicKey,
          storedSignCount: 0,
        }),
      );
      expect(verified.signCount).toBe(1);

      const tampered = await auth.assert(loginChallenge, { tamper: true });
      expect(
        await failure(
          verifyAssertion({
            ...tampered.response,
            expectedChallenge: loginChallenge,
            rp,
            publicKey: registered.publicKey,
            storedSignCount: 0,
          }),
        ),
      ).toBe("invalid signature");
    });
  });
}

describe("WebAuthn negative cases", () => {
  const setup = async () => {
    const auth = await makeAuthenticator(rp);
    const challenge = randomToken();
    const credential = await auth.register(challenge);
    const registered = await Effect.runPromise(
      verifyRegistration({
        clientDataJSON: credential.response.clientDataJSON,
        attestationObject: credential.response.attestationObject,
        expectedChallenge: challenge,
        rp,
      }),
    );
    const assertWith = async (
      opts: Parameters<typeof auth.assert>[1],
      overrides: { challenge?: string; storedSignCount?: number; rp?: RelyingParty } = {},
    ) => {
      const c = randomToken();
      const assertion = await auth.assert(c, opts);
      return failure(
        verifyAssertion({
          ...assertion.response,
          expectedChallenge: overrides.challenge ?? c,
          rp: overrides.rp ?? rp,
          publicKey: registered.publicKey,
          storedSignCount: overrides.storedSignCount ?? 0,
        }),
      );
    };
    return { auth, assertWith };
  };

  const registerWith = async (
    opts: Parameters<Awaited<ReturnType<typeof makeAuthenticator>>["register"]>[1],
    expected?: string,
  ) => {
    const auth = await makeAuthenticator(rp);
    const challenge = randomToken();
    const credential = await auth.register(challenge, opts);
    return failure(
      verifyRegistration({
        clientDataJSON: credential.response.clientDataJSON,
        attestationObject: credential.response.attestationObject,
        expectedChallenge: expected ?? challenge,
        rp,
      }),
    );
  };

  test("registration: challenge, origin, type, rpId and flags", async () => {
    expect(await registerWith({}, "other")).toBe("challenge mismatch");
    expect(await registerWith({ clientData: { origin: "https://evil.example" } })).toBe(
      "origin mismatch",
    );
    expect(await registerWith({ clientData: { type: "webauthn.get" } })).toBe(
      "clientData type is not webauthn.create",
    );
    expect(await registerWith({ rpId: "evil.example" })).toBe("rpIdHash mismatch");
    expect(await registerWith({ flags: 0x44 })).toBe("user presence flag not set");
    expect(await registerWith({ clientData: { crossOrigin: true } })).toBe(
      "cross-origin requests are not allowed",
    );
  });

  test("registration: attestation formats other than none are accepted but not trusted", async () => {
    const auth = await makeAuthenticator(rp);
    const challenge = randomToken();
    const credential = await auth.register(challenge, { fmt: "packed" });
    const result = await Effect.runPromise(
      verifyRegistration({
        clientDataJSON: credential.response.clientDataJSON,
        attestationObject: credential.response.attestationObject,
        expectedChallenge: challenge,
        rp,
      }),
    );
    expect(result.credentialId).toBe(auth.credentialId);
  });

  test("registration: malformed input", async () => {
    const result = await failure(
      verifyRegistration({
        clientDataJSON: toBase64Url(new TextEncoder().encode("not json")),
        attestationObject: "",
        expectedChallenge: "x",
        rp,
      }),
    );
    expect(result).toBe("invalid clientDataJSON");
    const challenge = randomToken();
    const auth = await makeAuthenticator(rp);
    const credential = await auth.register(challenge);
    expect(
      await failure(
        verifyRegistration({
          clientDataJSON: credential.response.clientDataJSON,
          attestationObject: toBase64Url(Uint8Array.of(0x43, 1)),
          expectedChallenge: challenge,
          rp,
        }),
      ),
    ).toStartWith("invalid CBOR");
  });

  test("assertion: wrong challenge, origin, type, rp and missing UP", async () => {
    const { assertWith } = await setup();
    expect(await assertWith({}, { challenge: "nope" })).toBe("challenge mismatch");
    expect(await assertWith({ clientData: { origin: "http://clify.example.com" } })).toBe(
      "origin mismatch",
    );
    expect(await assertWith({ type: "webauthn.create" })).toBe(
      "clientData type is not webauthn.get",
    );
    expect(
      await assertWith({}, { rp: { rpId: "example.com", origin: "https://clify.example.com" } }),
    ).toBe("rpIdHash mismatch");
    expect(await assertWith({ flags: 0x04 })).toBe("user presence flag not set");
  });

  test("assertion: sign count must increase when non-zero", async () => {
    const { assertWith } = await setup();
    expect(await assertWith({ signCount: 5 }, { storedSignCount: 5 })).toContain("counter");
    expect(await assertWith({ signCount: 0 }, { storedSignCount: 3 })).toContain("counter");
  });

  test("assertion: zero counters are allowed (authenticators without counters)", async () => {
    const auth = await makeAuthenticator(rp);
    const challenge = randomToken();
    const credential = await auth.register(challenge);
    const { publicKey } = await Effect.runPromise(
      verifyRegistration({
        clientDataJSON: credential.response.clientDataJSON,
        attestationObject: credential.response.attestationObject,
        expectedChallenge: challenge,
        rp,
      }),
    );
    const c = randomToken();
    const assertion = await auth.assert(c, { signCount: 0 });
    const result = await Effect.runPromise(
      verifyAssertion({
        ...assertion.response,
        expectedChallenge: c,
        rp,
        publicKey,
        storedSignCount: 0,
      }),
    );
    expect(result.signCount).toBe(0);
  });

  test("assertion: signature from another key", async () => {
    const other = await makeAuthenticator(rp);
    const mine = await makeAuthenticator(rp);
    const challenge = randomToken();
    const reg = await mine.register(challenge);
    const { publicKey } = await Effect.runPromise(
      verifyRegistration({
        clientDataJSON: reg.response.clientDataJSON,
        attestationObject: reg.response.attestationObject,
        expectedChallenge: challenge,
        rp,
      }),
    );
    const c = randomToken();
    const assertion = await other.assert(c);
    expect(
      await failure(
        verifyAssertion({
          ...assertion.response,
          expectedChallenge: c,
          rp,
          publicKey,
          storedSignCount: 0,
        }),
      ),
    ).toBe("invalid signature");
  });
});

describe("cookies", () => {
  test("session cookie attributes", () => {
    const cookie = sessionCookie("abc");
    expect(cookie).toContain("clify_session=abc");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain(`Max-Age=${30 * 24 * 3600}`);
    expect(clearSessionCookie()).toContain("Max-Age=0");
  });

  test("reads one cookie among many", () => {
    const request = new Request("https://x", {
      headers: { Cookie: "a=1; clify_session=tok; clify_team=team_1" },
    });
    expect(readCookie(request, "clify_session")).toBe("tok");
    expect(readCookie(request, "clify_team")).toBe("team_1");
    expect(readCookie(request, "missing")).toBeUndefined();
  });
});
