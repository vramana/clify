/** RSA keys in the PEM format GitHub hands out (PKCS#1), and a fake GitHub API. */
import { fromBase64Url } from "../src/lib/crypto.ts";

const readTlv = (bytes: Uint8Array, pos: number) => {
  let length = bytes[pos + 1]!;
  let header = 2;
  if (length & 0x80) {
    const n = length & 0x7f;
    length = 0;
    for (let i = 0; i < n; i++) length = (length << 8) | bytes[pos + 2 + i]!;
    header += n;
  }
  return { start: pos + header, end: pos + header + length };
};

const pem = (label: string, der: Uint8Array) => {
  const base64 = btoa(String.fromCharCode(...der));
  const lines = base64.match(/.{1,64}/g)!.join("\n");
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
};

export const makeGithubKey = async () => {
  const keys = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: Uint8Array.of(1, 0, 1),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer,
  );
  // PrivateKeyInfo ::= SEQUENCE { version, algorithm, OCTET STRING privateKey }
  const outer = readTlv(pkcs8, 0);
  const version = readTlv(pkcs8, outer.start);
  const algorithm = readTlv(pkcs8, version.end);
  const key = readTlv(pkcs8, algorithm.end);
  return {
    publicKey: keys.publicKey,
    pkcs1Pem: pem("RSA PRIVATE KEY", pkcs8.slice(key.start, key.end)),
    pkcs8Pem: pem("PRIVATE KEY", pkcs8),
  };
};

/** Verifies an RS256 JWT and returns its payload. */
export const verifyJwt = async (jwt: string, publicKey: CryptoKey) => {
  const [header, payload, signature] = jwt.split(".") as [string, string, string];
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    fromBase64Url(signature),
    new TextEncoder().encode(`${header}.${payload}`),
  );
  if (!ok) throw new Error("bad JWT signature");
  return {
    header: JSON.parse(new TextDecoder().decode(fromBase64Url(header))) as Record<string, unknown>,
    payload: JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as Record<
      string,
      unknown
    >,
  };
};

export interface FakeCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string | undefined;
}

/** Routes `METHOD url` to handlers; records every call. Unknown routes answer 404. */
export const fakeFetch = (
  handlers: Record<string, (call: FakeCall) => Response | Promise<Response>>,
) => {
  const calls: FakeCall[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const call: FakeCall = {
      method: init?.method ?? "GET",
      url: input,
      headers: new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const handler = handlers[`${call.method} ${call.url}`];
    return handler ? handler(call) : new Response("not found", { status: 404 });
  };
  return { fetch, calls };
};
