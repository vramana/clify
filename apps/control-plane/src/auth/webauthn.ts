/**
 * WebAuthn registration and assertion verification on WebCrypto.
 *
 * Registration uses `attestation: "none"`: the attestation statement is not verified, only
 * the authenticator data and the credential public key it carries. Supported algorithms are
 * ES256 (COSE -7) and RS256 (COSE -257).
 */
import { Effect, Result, Schema } from "effect";
import { type Bytes, fromBase64Url, toBase64Url, timingSafeEqual } from "../lib/crypto.ts";
import { CborError, decodeCbor, decodeCborItem, isCborMap, type CborValue } from "./cbor.ts";

export class WebAuthnError extends Schema.TaggedError<WebAuthnError>()("WebAuthnError", {
  message: Schema.String,
}) {}

const fail = (message: string) => new WebAuthnError({ message });

export const ES256 = -7;
export const RS256 = -257;
export type CoseAlgorithm = typeof ES256 | typeof RS256;

export interface RelyingParty {
  /** Hostname of PUBLIC_URL. */
  readonly rpId: string;
  /** Origin of PUBLIC_URL, e.g. https://clify.example.com. */
  readonly origin: string;
}

export const relyingParty = (publicUrl: string): RelyingParty => {
  const url = new URL(publicUrl);
  return { rpId: url.hostname, origin: url.origin };
};

// ---------------------------------------------------------------------------
// Authenticator data
// ---------------------------------------------------------------------------

export interface AuthenticatorData {
  readonly rpIdHash: Uint8Array;
  readonly userPresent: boolean;
  readonly userVerified: boolean;
  readonly signCount: number;
  readonly attested?: {
    readonly aaguid: Uint8Array;
    readonly credentialId: Uint8Array;
    /** COSE_Key bytes exactly as the authenticator encoded them. */
    readonly publicKey: Uint8Array;
  };
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;

export const parseAuthenticatorData = (bytes: Uint8Array): AuthenticatorData => {
  if (bytes.length < 37) throw fail("authenticator data too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[32]!;
  const base = {
    rpIdHash: bytes.slice(0, 32),
    userPresent: (flags & FLAG_UP) !== 0,
    userVerified: (flags & FLAG_UV) !== 0,
    signCount: view.getUint32(33),
  };
  let pos = 37;
  let attested: AuthenticatorData["attested"];
  if (flags & FLAG_AT) {
    if (bytes.length < pos + 18) throw fail("attested credential data too short");
    const aaguid = bytes.slice(pos, pos + 16);
    const idLength = view.getUint16(pos + 16);
    pos += 18;
    if (idLength === 0 || idLength > 1023 || bytes.length < pos + idLength) {
      throw fail("invalid credential id length");
    }
    const credentialId = bytes.slice(pos, pos + idLength);
    pos += idLength;
    const { end } = decodeCborItem(bytes, pos);
    attested = { aaguid, credentialId, publicKey: bytes.slice(pos, end) };
    pos = end;
  }
  if (flags & FLAG_ED) pos = decodeCborItem(bytes, pos).end;
  if (pos !== bytes.length) throw fail("trailing bytes in authenticator data");
  return attested ? { ...base, attested } : base;
};

// ---------------------------------------------------------------------------
// COSE keys and signatures
// ---------------------------------------------------------------------------

const bytesField = (map: ReadonlyMap<string | number, CborValue>, key: number): Uint8Array => {
  const value = map.get(key);
  if (!(value instanceof Uint8Array)) throw fail(`COSE key field ${key} missing`);
  return value;
};

/** The JWK members we produce; spelled out because Bun's and Workers' DOM types differ. */
interface PublicJwk {
  readonly kty: "EC" | "RSA";
  readonly crv?: string;
  readonly x?: string;
  readonly y?: string;
  readonly n?: string;
  readonly e?: string;
  readonly alg?: string;
}

/** COSE_Key -> algorithm and JWK for WebCrypto import. */
export const coseToJwk = (cose: Uint8Array): { alg: CoseAlgorithm; jwk: PublicJwk } => {
  const key = decodeCbor(cose);
  if (!isCborMap(key)) throw fail("COSE key is not a map");
  const kty = key.get(1);
  const alg = key.get(3);
  if (alg === ES256 && kty === 2) {
    if (key.get(-1) !== 1) throw fail("unsupported EC curve");
    const x = bytesField(key, -2);
    const y = bytesField(key, -3);
    if (x.length !== 32 || y.length !== 32) throw fail("invalid P-256 coordinates");
    return {
      alg: ES256,
      jwk: { kty: "EC", crv: "P-256", x: toBase64Url(x as Bytes), y: toBase64Url(y as Bytes) },
    };
  }
  if (alg === RS256 && kty === 3) {
    const n = bytesField(key, -1);
    const e = bytesField(key, -2);
    if (n.length < 256) throw fail("RSA key shorter than 2048 bits");
    return {
      alg: RS256,
      jwk: { kty: "RSA", n: toBase64Url(n as Bytes), e: toBase64Url(e as Bytes), alg: "RS256" },
    };
  }
  throw fail(`unsupported COSE key (kty ${String(kty)}, alg ${String(alg)})`);
};

const importParams = (alg: CoseAlgorithm) =>
  alg === ES256
    ? { name: "ECDSA", namedCurve: "P-256" }
    : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

const verifyParams = (alg: CoseAlgorithm) =>
  alg === ES256 ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };

/** ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }` -> raw r||s, each `size` bytes. */
export const derToRawSignature = (der: Uint8Array, size = 32): Bytes => {
  let pos = 0;
  const readLength = (): number => {
    const first = der[pos++];
    if (first === undefined) throw fail("truncated DER signature");
    if (first < 0x80) return first;
    if (first !== 0x81) throw fail("unsupported DER length");
    const len = der[pos++];
    if (len === undefined) throw fail("truncated DER signature");
    return len;
  };
  const readInteger = (): Uint8Array => {
    if (der[pos++] !== 0x02) throw fail("expected DER integer");
    const len = readLength();
    if (len === 0 || pos + len > der.length) throw fail("invalid DER integer");
    let value = der.subarray(pos, pos + len);
    pos += len;
    while (value.length > 1 && value[0] === 0) value = value.subarray(1);
    if (value.length > size) throw fail("DER integer too large");
    return value;
  };
  if (der[pos++] !== 0x30) throw fail("expected DER sequence");
  if (readLength() !== der.length - pos) throw fail("invalid DER sequence length");
  const r = readInteger();
  const s = readInteger();
  if (pos !== der.length) throw fail("trailing bytes in DER signature");
  const raw = new Uint8Array(size * 2);
  raw.set(r, size - r.length);
  raw.set(s, size * 2 - s.length);
  return raw;
};

// ---------------------------------------------------------------------------
// Client data
// ---------------------------------------------------------------------------

const ClientData = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    challenge: Schema.String,
    origin: Schema.String,
    crossOrigin: Schema.optionalKey(Schema.Boolean),
  }),
);
const decodeClientData = Schema.decodeUnknownResult(ClientData);

const decodeB64 = (value: string, field: string) =>
  Effect.try({ try: () => fromBase64Url(value), catch: () => fail(`${field} is not base64url`) });

const sync = <A>(f: () => A) =>
  Effect.try({
    try: f,
    catch: (error) =>
      error instanceof WebAuthnError
        ? error
        : error instanceof CborError
          ? fail(`invalid CBOR: ${error.message}`)
          : fail(String(error)),
  });

const checkClientData = Effect.fnUntraced(function* (
  clientDataJSON: Bytes,
  type: "webauthn.create" | "webauthn.get",
  expectedChallenge: string,
  rp: RelyingParty,
) {
  const text = yield* sync(() =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(clientDataJSON),
  );
  const decoded = decodeClientData(text);
  if (Result.isFailure(decoded)) return yield* fail("invalid clientDataJSON");
  const data = decoded.success;
  if (data.type !== type) return yield* fail(`clientData type is not ${type}`);
  if (!timingSafeEqual(data.challenge, expectedChallenge)) return yield* fail("challenge mismatch");
  if (data.origin !== rp.origin) return yield* fail("origin mismatch");
  if (data.crossOrigin === true) return yield* fail("cross-origin requests are not allowed");
});

const checkRpIdHash = Effect.fnUntraced(function* (authData: AuthenticatorData, rpId: string) {
  const expected = new Uint8Array(
    yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId))),
  );
  if (!timingSafeEqual(toBase64Url(authData.rpIdHash as Bytes), toBase64Url(expected))) {
    return yield* fail("rpIdHash mismatch");
  }
  if (!authData.userPresent) return yield* fail("user presence flag not set");
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface RegistrationInput {
  /** base64url */
  readonly clientDataJSON: string;
  /** base64url */
  readonly attestationObject: string;
  readonly expectedChallenge: string;
  readonly rp: RelyingParty;
}

export interface VerifiedRegistration {
  /** base64url */
  readonly credentialId: string;
  /** base64url COSE_Key */
  readonly publicKey: string;
  readonly alg: CoseAlgorithm;
  readonly signCount: number;
  readonly userVerified: boolean;
}

export const verifyRegistration = Effect.fn("verifyRegistration")(function* (
  input: RegistrationInput,
): Effect.fn.Return<VerifiedRegistration, WebAuthnError> {
  const clientData = yield* decodeB64(input.clientDataJSON, "clientDataJSON");
  yield* checkClientData(clientData, "webauthn.create", input.expectedChallenge, input.rp);

  const attestationBytes = yield* decodeB64(input.attestationObject, "attestationObject");
  const attestation = yield* sync(() => decodeCbor(attestationBytes));
  if (!isCborMap(attestation)) return yield* fail("attestation object is not a map");
  const fmt = attestation.get("fmt");
  const authDataBytes = attestation.get("authData");
  if (typeof fmt !== "string" || !(authDataBytes instanceof Uint8Array)) {
    return yield* fail("attestation object is missing fmt or authData");
  }
  // We ask for no attestation; a statement some authenticators still send is ignored.
  const authData = yield* sync(() => parseAuthenticatorData(authDataBytes));
  yield* checkRpIdHash(authData, input.rp.rpId);
  if (!authData.attested) return yield* fail("no attested credential data");

  const { alg, jwk } = yield* sync(() => coseToJwk(authData.attested!.publicKey));
  yield* Effect.tryPromise({
    try: () => crypto.subtle.importKey("jwk", jwk, importParams(alg), false, ["verify"]),
    catch: () => fail("credential public key cannot be imported"),
  });
  return {
    credentialId: toBase64Url(authData.attested.credentialId as Bytes),
    publicKey: toBase64Url(authData.attested.publicKey as Bytes),
    alg,
    signCount: authData.signCount,
    userVerified: authData.userVerified,
  };
});

// ---------------------------------------------------------------------------
// Assertion
// ---------------------------------------------------------------------------

export interface AssertionInput {
  /** base64url */
  readonly clientDataJSON: string;
  /** base64url */
  readonly authenticatorData: string;
  /** base64url */
  readonly signature: string;
  readonly expectedChallenge: string;
  readonly rp: RelyingParty;
  /** Stored base64url COSE_Key. */
  readonly publicKey: string;
  readonly storedSignCount: number;
}

export const verifyAssertion = Effect.fn("verifyAssertion")(function* (
  input: AssertionInput,
): Effect.fn.Return<{ signCount: number; userVerified: boolean }, WebAuthnError> {
  const clientData = yield* decodeB64(input.clientDataJSON, "clientDataJSON");
  yield* checkClientData(clientData, "webauthn.get", input.expectedChallenge, input.rp);

  const authDataBytes = yield* decodeB64(input.authenticatorData, "authenticatorData");
  const authData = yield* sync(() => parseAuthenticatorData(authDataBytes));
  yield* checkRpIdHash(authData, input.rp.rpId);

  const coseBytes = yield* decodeB64(input.publicKey, "publicKey");
  const { alg, jwk } = yield* sync(() => coseToJwk(coseBytes));
  const key = yield* Effect.tryPromise({
    try: () => crypto.subtle.importKey("jwk", jwk, importParams(alg), false, ["verify"]),
    catch: () => fail("stored public key cannot be imported"),
  });

  const signatureBytes = yield* decodeB64(input.signature, "signature");
  const signature =
    alg === ES256 ? yield* sync(() => derToRawSignature(signatureBytes)) : signatureBytes;
  const clientDataHash = new Uint8Array(
    yield* Effect.promise(() => crypto.subtle.digest("SHA-256", clientData)),
  );
  const signed = new Uint8Array(authDataBytes.length + clientDataHash.length);
  signed.set(authDataBytes);
  signed.set(clientDataHash, authDataBytes.length);
  const valid = yield* Effect.tryPromise({
    try: () => crypto.subtle.verify(verifyParams(alg), key, signature, signed),
    catch: () => fail("signature verification failed"),
  });
  if (!valid) return yield* fail("invalid signature");

  if (
    (authData.signCount !== 0 || input.storedSignCount !== 0) &&
    authData.signCount <= input.storedSignCount
  ) {
    return yield* fail("signature counter did not increase; the authenticator may be cloned");
  }
  return { signCount: authData.signCount, userVerified: authData.userVerified };
});
