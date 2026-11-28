import { Result, Schema, SchemaIssue } from "effect";

/** Field name -> message shown next to that field. `_form` is for errors not tied to one field. */
export type FieldErrors = Readonly<Record<string, string>>;

export type FormInput = Readonly<Record<string, string | ReadonlyArray<string>>>;

export type Decoded<A> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly errors: FieldErrors };

const MAX_BODY_BYTES = 64 * 1024;

export class BodyTooLarge extends Error {}

/**
 * Reads an `application/x-www-form-urlencoded` body. Fields listed in `multi` keep every
 * value (checkbox groups); the rest keep the last one.
 */
export const readForm = async (
  request: Request,
  multi: ReadonlyArray<string> = [],
): Promise<FormInput> => {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new BodyTooLarge("Form body too large");
  const params = new URLSearchParams(text);
  const out: Record<string, string | ReadonlyArray<string>> = {};
  for (const key of new Set(params.keys())) {
    out[key] = multi.includes(key) ? params.getAll(key) : (params.getAll(key).at(-1) ?? "");
  }
  for (const key of multi) out[key] ??= [];
  return out;
};

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

export const decodeWith = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownResult(schema, {
    errors: "all",
    onExcessProperty: "ignore",
  });
  return (input: unknown): Decoded<S["Type"]> => {
    const result = decode(input);
    if (Result.isSuccess(result)) return { ok: true, value: result.success };
    const errors: Record<string, string> = {};
    for (const issue of formatIssues(result.failure.issue).issues) {
      const head = issue.path?.[0];
      const key = head === undefined ? "_form" : String(typeof head === "object" ? head.key : head);
      errors[key] ??= issue.message;
    }
    return { ok: false, errors };
  };
};

// Field schemas -----------------------------------------------------------------------------

/** Trimmed, non-empty, at most `max` characters. */
export const text = (message: string, max = 200) =>
  Schema.Trim.check(
    Schema.isMinLength(1, { message }),
    Schema.isMaxLength(max, { message: `Use at most ${max} characters` }),
  ).annotateKey({ messageMissingKey: message });

/** Trimmed text that must match `pattern`, at most `max` characters. */
export const matching = (pattern: RegExp, message: string, max = 2000) =>
  Schema.Trim.check(
    Schema.isPattern(pattern, { message }),
    Schema.isMaxLength(max, { message: `Use at most ${max} characters` }),
  ).annotateKey({ messageMissingKey: message });

export const oneOf = <const L extends ReadonlyArray<string>>(values: L, message: string) =>
  Schema.Literals(values).annotate({ message }).annotateKey({ messageMissingKey: message });

/** Checkbox: browsers send "on" when checked and nothing otherwise. */
export const checkbox = Schema.optionalKey(Schema.Literal("on"));
