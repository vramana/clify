/** Names that fit the protocol `Name` pattern `^[a-z0-9][a-z0-9-]{0,62}$`. */

const fnv1a = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
};

/** Lowercases, maps `_`/`.` and other invalid characters to `-`, and keeps the result ≤ 63 chars. */
export const sanitizeName = (raw: string): string => {
  let s = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  if (s === "") s = `x${fnv1a(raw)}`;
  if (s.length > 63) s = `${s.slice(0, 54).replace(/-+$/, "")}-${fnv1a(raw)}`;
  return s;
};

/** `<prefix>-<suffix>` as a valid name; long results keep a hash so they stay unique. */
export const joinName = (prefix: string, suffix: string): string => {
  const full = `${prefix}-${suffix}`;
  return full.length <= 63 ? full : sanitizeName(full);
};

/** Unique sanitized names for Compose service names, in order. */
export const sanitizeServiceNames = (names: ReadonlyArray<string>): ReadonlyMap<string, string> => {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const n of names) {
    let s = sanitizeName(n);
    for (let i = 2; used.has(s); i++) s = joinName(sanitizeName(n), String(i));
    used.add(s);
    out.set(n, s);
  }
  return out;
};
