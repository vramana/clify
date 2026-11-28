/**
 * coolify.json, strict subset (see docs/decisions.md and docs/upstream/coolify-json.md).
 *
 * Pure: no I/O, no clock, no randomness except through the `generate` callback.
 */
export type * from "./types.ts";
export { ConfigError, ConfigIssue, NotImplemented } from "./errors.ts";
export { mergeOverride, parseConfig, resolveEnvironment } from "./file.ts";
export { canonicalJson, fingerprint, fnv1a64 } from "./fingerprint.ts";
export { diffFields, parseImage, planEnvironment } from "./plan.ts";
export { generatedKey, resolveVariables } from "./variables.ts";
export { lowerApplication, lowerDatabase, toBase64 } from "./lower.ts";
export { DEFAULT_IMAGES } from "./resources.ts";
export { parseCpus, parseMemoryMb } from "./units.ts";
