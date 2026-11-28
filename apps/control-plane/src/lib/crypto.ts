/**
 * WebCrypto helpers shared by all Durable Objects. Work in workerd and in Bun.
 *
 * Secrets at rest are AES-256-GCM encrypted with a key derived from MASTER_KEY.
 * Tokens (sessions, API tokens, agent tokens, enrollment tokens) are stored as SHA-256
 * hashes only and compared by hash.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

export const fromBase64Url = (value: string): Bytes => {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};

export type Bytes = Uint8Array<ArrayBuffer>;

export const randomBytes = (length: number): Bytes =>
  crypto.getRandomValues(new Uint8Array(length));

/** URL-safe random token, 32 bytes by default. */
export const randomToken = (bytes = 32): string => toBase64Url(randomBytes(bytes));

/** Sortable-enough id: `${prefix}_` + 16 random bytes as lowercase hex. */
export const randomId = (prefix: string): string =>
  `${prefix}_${[...randomBytes(10)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

export const sha256Hex = async (value: string | Bytes): Promise<string> => {
  const data = typeof value === "string" ? encoder.encode(value) : value;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

export const hmacSha256Hex = async (secret: string, body: string | Bytes): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const data = typeof body === "string" ? encoder.encode(body) : body;
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** Constant-time comparison of two strings of the same length. */
export const timingSafeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export interface SecretBox {
  /** `aad` binds the ciphertext to its purpose, e.g. "team:t_1:var:DATABASE_URL". */
  encrypt(plaintext: string, aad: string): Promise<string>;
  decrypt(ciphertext: string, aad: string): Promise<string>;
}

/** AES-256-GCM. Output format: `v1.` + base64url(12-byte iv || ciphertext). */
export const secretBox = async (masterKeyBase64: string): Promise<SecretBox> => {
  const raw = Uint8Array.from(atob(masterKeyBase64), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("MASTER_KEY must be 32 bytes, base64 encoded");
  const hkdf = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: encoder.encode("clify/secrets/v1"),
    },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  return {
    async encrypt(plaintext, aad) {
      const iv = randomBytes(12);
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
          key,
          encoder.encode(plaintext),
        ),
      );
      const out = new Uint8Array(iv.length + sealed.length);
      out.set(iv);
      out.set(sealed, iv.length);
      return `v1.${toBase64Url(out)}`;
    },
    async decrypt(ciphertext, aad) {
      if (!ciphertext.startsWith("v1.")) throw new Error("unknown secret format");
      const bytes = fromBase64Url(ciphertext.slice(3));
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(aad) },
        key,
        bytes.slice(12),
      );
      return decoder.decode(plain);
    },
  };
};
