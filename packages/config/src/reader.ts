/**
 * A small strict reader over parsed JSON. It walks objects key by key so that every
 * unsupported key gets its own issue with a JSON path, and decodes leaves with Schema.
 */
import { Result, Schema } from "effect";
import { ConfigIssue } from "./errors.ts";

export type Obj = Readonly<Record<string, unknown>>;

export class Issues {
  readonly list: Array<ConfigIssue> = [];
  add(path: string, message: string): void {
    this.list.push(new ConfigIssue({ path, message }));
  }
  get ok(): boolean {
    return this.list.length === 0;
  }
}

export const isObject = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const plainSegment = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;

export const at = (path: string, key: string | number): string => {
  if (typeof key === "number") return `${path}[${key}]`;
  if (!plainSegment.test(key)) return `${path}[${JSON.stringify(key)}]`;
  return path === "" ? key : `${path}.${key}`;
};

export const decode = <S extends Schema.ConstraintDecoder<unknown>>(
  issues: Issues,
  path: string,
  schema: S,
  value: unknown,
): S["Type"] | undefined => {
  const result = Schema.decodeUnknownResult(schema)(value);
  if (Result.isFailure(result)) {
    issues.add(path, result.failure.message);
    return undefined;
  }
  return result.success;
};

export interface KeyPolicy {
  /** Keys this object accepts. */
  readonly accept: ReadonlyArray<string>;
  /** Upstream keys clify does not support, with an explanation. */
  readonly reasons?: Readonly<Record<string, string>>;
  /** Keys that must be present. */
  readonly required?: ReadonlyArray<string>;
}

/**
 * Reports every key outside `accept`. A `null` value means "unset" upstream, so a null
 * unsupported key is equivalent to leaving it out and is accepted. `x-` keys are allowed.
 */
export const checkKeys = (issues: Issues, path: string, obj: Obj, policy: KeyPolicy): void => {
  for (const key of Object.keys(obj)) {
    if (policy.accept.includes(key) || key.startsWith("x-")) continue;
    if (obj[key] === null) continue;
    const reason = policy.reasons?.[key];
    issues.add(
      at(path, key),
      reason !== undefined ? `"${key}" is not supported: ${reason}` : `"${key}" is not supported`,
    );
  }
  for (const key of policy.required ?? []) {
    if (obj[key] === undefined || obj[key] === null)
      issues.add(at(path, key), `"${key}" is required`);
  }
};

/** Reads an object value, reporting a type issue. `null` and absent both return undefined. */
export const readObject = (issues: Issues, path: string, value: unknown): Obj | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) {
    issues.add(path, "Expected an object");
    return undefined;
  }
  return value;
};

export const readArray = (
  issues: Issues,
  path: string,
  value: unknown,
): ReadonlyArray<unknown> | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    issues.add(path, "Expected an array");
    return undefined;
  }
  return value;
};

const optional =
  <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  (issues: Issues, path: string, value: unknown): S["Type"] | undefined =>
    value === undefined || value === null ? undefined : decode(issues, path, schema, value);

export const readString = optional(Schema.String);
export const readNonEmptyString = optional(Schema.NonEmptyString);
export const readBoolean = optional(Schema.Boolean);

/** `{ ...(value !== undefined ? { key: value } : {}) }` for exactOptionalPropertyTypes. */
export const opt = <K extends string, V>(key: K, value: V | undefined): { readonly [P in K]?: V } =>
  (value === undefined ? {} : { [key]: value }) as { readonly [P in K]?: V };
