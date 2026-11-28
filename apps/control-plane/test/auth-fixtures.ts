/** A software WebAuthn authenticator for tests: builds the same bytes a browser would send. */
import { toBase64Url } from "../src/lib/crypto.ts";

type Cbor = number | string | Uint8Array | ReadonlyArray<Cbor> | Map<number | string, Cbor>;

const head = (major: number, n: number): number[] => {
  if (n < 24) return [(major << 5) | n];
  if (n < 0x100) return [(major << 5) | 24, n];
  if (n < 0x10000) return [(major << 5) | 25, n >> 8, n & 0xff];
  return [(major << 5) | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
};

export const encodeCbor = (value: Cbor): Uint8Array => {
  const out: number[] = [];
  const write = (v: Cbor) => {
    if (typeof v === "number") out.push(...(v >= 0 ? head(0, v) : head(1, -1 - v)));
    else if (typeof v === "string") {
      const bytes = new TextEncoder().encode(v);
      out.push(...head(3, bytes.length), ...bytes);
    } else if (v instanceof Uint8Array) out.push(...head(2, v.length), ...v);
    else if (v instanceof Map) {
      out.push(...head(5, v.size));
      for (const [k, x] of v) {
        write(k);
        write(x);
      }
    } else {
      out.push(...head(4, v.length));
      for (const x of v) write(x);
    }
  };
  write(value);
  return Uint8Array.from(out);
};

export const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const sha256 = async (data: Uint8Array<ArrayBuffer> | string) =>
  new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      typeof data === "string" ? new TextEncoder().encode(data) : data,
    ),
  );

const derInteger = (raw: Uint8Array): number[] => {
  let i = 0;
  while (i < raw.length - 1 && raw[i] === 0) i++;
  const body = [...raw.subarray(i)];
  if (body[0]! & 0x80) body.unshift(0);
  return [0x02, body.length, ...body];
};

/** WebCrypto ECDSA signatures are raw r||s; authenticators send ASN.1 DER. */
export const rawToDer = (raw: Uint8Array): Uint8Array => {
  const r = derInteger(raw.subarray(0, 32));
  const s = derInteger(raw.subarray(32));
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s]);
};

const b64 = (bytes: Uint8Array) => toBase64Url(bytes as Uint8Array<ArrayBuffer>);

export interface AuthenticatorOptions {
  readonly alg?: "ES256" | "RS256";
  readonly rpId: string;
  readonly origin: string;
}

export type Authenticator = Awaited<ReturnType<typeof makeAuthenticator>>;

export const makeAuthenticator = async ({ alg = "ES256", rpId, origin }: AuthenticatorOptions) => {
  const keys = (
    alg === "ES256"
      ? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
          "sign",
          "verify",
        ])
      : await crypto.subtle.generateKey(
          {
            name: "RSASSA-PKCS1-v1_5",
            modulusLength: 2048,
            publicExponent: Uint8Array.of(1, 0, 1),
            hash: "SHA-256",
          },
          true,
          ["sign", "verify"],
        )
  ) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  const fromJwk = (v: string | undefined) =>
    Uint8Array.from(atob(v!.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  const coseKey = encodeCbor(
    alg === "ES256"
      ? new Map<number, Cbor>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, fromJwk(jwk.x)],
          [-3, fromJwk(jwk.y)],
        ])
      : new Map<number, Cbor>([
          [1, 3],
          [3, -257],
          [-1, fromJwk(jwk.n)],
          [-2, fromJwk(jwk.e)],
        ]),
  );
  const credentialId = crypto.getRandomValues(new Uint8Array(16));
  const state = { signCount: 0 };

  const authData = async (flags: number, signCount: number, attested?: Uint8Array) => {
    const count = new Uint8Array(4);
    new DataView(count.buffer).setUint32(0, signCount);
    return concat(await sha256(rpId), Uint8Array.of(flags), count, attested ?? new Uint8Array());
  };

  const clientData = (type: string, challenge: string, overrides: Record<string, unknown> = {}) =>
    new TextEncoder().encode(JSON.stringify({ type, challenge, origin, ...overrides }));

  return {
    alg,
    credentialId: b64(credentialId),
    state,
    coseKey,

    async register(
      challenge: string,
      opts: {
        clientData?: Record<string, unknown>;
        flags?: number;
        rpId?: string;
        fmt?: string;
      } = {},
    ) {
      const idLength = Uint8Array.of(credentialId.length >> 8, credentialId.length & 0xff);
      const attested = concat(new Uint8Array(16), idLength, credentialId, coseKey);
      let data = await authData(opts.flags ?? 0x45, state.signCount, attested);
      if (opts.rpId) data = concat(await sha256(opts.rpId), data.subarray(32));
      const attestationObject = encodeCbor(
        new Map<string, Cbor>([
          ["fmt", opts.fmt ?? "none"],
          ["attStmt", new Map()],
          ["authData", data],
        ]),
      );
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: "public-key" as const,
        response: {
          clientDataJSON: b64(clientData("webauthn.create", challenge, opts.clientData)),
          attestationObject: b64(attestationObject),
          transports: ["internal"],
        },
      };
    },

    async assert(
      challenge: string,
      opts: {
        clientData?: Record<string, unknown>;
        flags?: number;
        signCount?: number;
        userHandle?: string;
        tamper?: boolean;
        type?: string;
      } = {},
    ) {
      state.signCount = opts.signCount ?? state.signCount + 1;
      const data = await authData(opts.flags ?? 0x05, state.signCount);
      const client = clientData(opts.type ?? "webauthn.get", challenge, opts.clientData);
      const signed = concat(data, await sha256(client as Uint8Array<ArrayBuffer>));
      const raw = new Uint8Array(
        await crypto.subtle.sign(
          alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" },
          keys.privateKey,
          signed,
        ),
      );
      const signature = alg === "ES256" ? rawToDer(raw) : raw;
      if (opts.tamper) data[data.length - 1] = data[data.length - 1]! ^ 1;
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: "public-key" as const,
        response: {
          clientDataJSON: b64(client),
          authenticatorData: b64(data),
          signature: b64(signature),
          ...(opts.userHandle ? { userHandle: opts.userHandle } : {}),
        },
      };
    },
  };
};
