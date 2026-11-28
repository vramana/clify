/**
 * Coolify magic variables (`SERVICE_PASSWORD_DB`, `SERVICE_URL_APP_3000`, ...).
 *
 * Mirrors `parseEnvVariable`, `parseServiceEnvironmentVariable` and `generateEnvValue` in
 * Coolify's bootstrap/helpers. Coolify only recognizes names with 2 or 3 underscores; we
 * also accept longer identifiers (`SERVICE_BASE64_64_SESSION_SECRET`) where Coolify would
 * silently leave the value empty.
 */

export type MagicVariable =
  | {
      readonly kind: "url" | "fqdn";
      /** Identifier as written, e.g. `AUTHENTIKSERVER` or `MY_API`. */
      readonly identifier: string;
      readonly port?: number;
    }
  | {
      readonly kind: "secret";
      readonly command: "PASSWORD" | "PASSWORDWITHSYMBOLS" | "BASE64" | "REALBASE64" | "HEX";
      readonly length: number;
    }
  | { readonly kind: "user"; readonly lowercase: boolean }
  | { readonly kind: "supabase"; readonly role: "anon" | "service_role" }
  | { readonly kind: "name"; readonly identifier: string };

const DEFAULT_LENGTH = {
  PASSWORD: 32,
  PASSWORDWITHSYMBOLS: 32,
  BASE64: 32,
  REALBASE64: 32,
  HEX: 32,
} as const;

const URL_RE = /^SERVICE_(URL|FQDN)_([A-Za-z0-9_]+?)(?:_(\d+))?$/;
const SECRET_RE =
  /^SERVICE_(PASSWORDWITHSYMBOLS|PASSWORD|REALBASE64|BASE64|HEX)(?:_(\d+))?_[A-Za-z0-9_]+$/;

export const parseMagic = (name: string): MagicVariable | null => {
  if (!name.startsWith("SERVICE_")) return null;
  const url = URL_RE.exec(name);
  if (url) {
    const port = url[3] === undefined ? undefined : Number(url[3]);
    const kind = url[1] === "URL" ? "url" : "fqdn";
    return port !== undefined && port >= 1 && port <= 65535
      ? { kind, identifier: url[2]!, port }
      : { kind, identifier: port === undefined ? url[2]! : `${url[2]}_${url[3]}` };
  }
  const secret = SECRET_RE.exec(name);
  if (secret) {
    const command = secret[1] as keyof typeof DEFAULT_LENGTH;
    const length = secret[2] === undefined ? DEFAULT_LENGTH[command] : Number(secret[2]);
    if (length > 0 && length <= 1024) return { kind: "secret", command, length };
    return null;
  }
  if (/^SERVICE_USER_[A-Za-z0-9_]+$/.test(name)) return { kind: "user", lowercase: false };
  if (/^SERVICE_LOWERCASEUSER_[A-Za-z0-9_]+$/.test(name)) return { kind: "user", lowercase: true };
  if (/^SERVICE_SUPABASEANON_[A-Za-z0-9_]+$/.test(name)) return { kind: "supabase", role: "anon" };
  if (/^SERVICE_SUPABASESERVICE_[A-Za-z0-9_]+$/.test(name)) {
    return { kind: "supabase", role: "service_role" };
  }
  const svcName = /^SERVICE_NAME_([A-Za-z0-9_]+)$/.exec(name);
  if (svcName) return { kind: "name", identifier: svcName[1]! };
  return null;
};

/** `SERVICE_URL_X` / `SERVICE_FQDN_X` declarations name a Compose service loosely. */
export const normalizeIdentifier = (s: string): string => s.toLowerCase().replace(/[-._]/g, "");

/** Finds the Compose service an identifier like `AUTHENTIKSERVER` or `MY_API` refers to. */
export const serviceForIdentifier = (
  identifier: string,
  services: ReadonlyArray<string>,
): string | undefined => {
  const lower = identifier.toLowerCase();
  const exact = services.find((s) => s === identifier || s.toLowerCase() === lower);
  if (exact !== undefined) return exact;
  const dashed = lower.replace(/_/g, "-");
  const byDash = services.find((s) => s.toLowerCase() === dashed);
  if (byDash !== undefined) return byDash;
  const norm = normalizeIdentifier(identifier);
  const matches = services.filter((s) => normalizeIdentifier(s) === norm);
  return matches.length === 1 ? matches[0] : undefined;
};

const hexToBase64 = (hex: string): string => {
  const bytes = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return btoa(String.fromCharCode(...bytes));
};

export type Generate = (kind: "password" | "base64" | "hex" | "user", length: number) => string;

/** A fresh value for a secret or user magic variable (Coolify's value formats and lengths). */
export const generateMagic = (
  magic: Extract<MagicVariable, { kind: "secret" | "user" }>,
  generate: Generate,
): string => {
  if (magic.kind === "user") {
    const user = generate("user", 16);
    return magic.lowercase ? user.toLowerCase() : user;
  }
  switch (magic.command) {
    case "PASSWORD":
    case "PASSWORDWITHSYMBOLS":
      return generate("password", magic.length);
    case "BASE64":
      return generate("base64", magic.length);
    case "HEX":
      return generate("hex", magic.length);
    case "REALBASE64":
      // base64 of `length` random bytes, like PHP's base64_encode(random_bytes(n)).
      return hexToBase64(generate("hex", magic.length * 2));
  }
};

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const encodeJson = (value: unknown): string =>
  base64url(new TextEncoder().encode(JSON.stringify(value)));

/** HS256 JWT signed with SERVICE_PASSWORD_JWT, like Coolify's SUPABASEANON/SUPABASESERVICE. */
export const supabaseJwt = async (
  role: "anon" | "service_role",
  secret: string,
  nowMs: number,
): Promise<string> => {
  const iat = Math.floor(nowMs / 60_000) * 60;
  const exp = iat + 100 * 365 * 24 * 3600;
  const unsigned = `${encodeJson({ typ: "JWT", alg: "HS256" })}.${encodeJson({ iss: "supabase", iat, exp, role })}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64url(new Uint8Array(sig))}`;
};
