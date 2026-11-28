import type { Resource } from "./types.ts";

/** JSON with sorted object keys and undefined members dropped. */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
  return `{${entries.join(",")}}`;
};

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const encoder = new TextEncoder();

/** FNV-1a 64 over UTF-8 bytes, as 16 hex digits. Not cryptographic: change detection only. */
export const fnv1a64 = (text: string): string => {
  let hash = FNV_OFFSET;
  for (const byte of encoder.encode(text)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * FNV_PRIME);
  }
  return hash.toString(16).padStart(16, "0");
};

/**
 * Stable hash of a resource spec. The key is left out so that a `moved` rename of an
 * unchanged resource keeps its fingerprint.
 */
export const fingerprint = (resource: Resource): string => {
  const { key: _key, ...spec } = resource;
  return fnv1a64(canonicalJson(spec));
};
