/**
 * Docker Compose variable interpolation: `$$`, `$VAR`, `${VAR}`, `${VAR:-d}`, `${VAR-d}`,
 * `${VAR:?e}`, `${VAR?e}`, `${VAR:+a}`, `${VAR+a}`. Defaults may nest further references.
 * One deliberate difference from Compose: see `required`.
 */

/** Value of a variable, or undefined when it is unset. */
export type Lookup = (name: string) => string | undefined;

export class RequiredVariableError extends Error {
  constructor(
    readonly variable: string,
    readonly detail: string,
  ) {
    super(
      detail === ""
        ? `required variable ${variable} is not set`
        : `required variable ${variable} is not set: ${detail}`,
    );
  }
}

const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;

/** Index of the `}` closing the `${` whose content starts at `start`, or -1. */
const closingBrace = (s: string, start: number): number => {
  let depth = 1;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === "$" && s[i + 1] === "{") {
      depth++;
      i++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
};

const OPERATORS = [":-", ":?", ":+", "-", "?", "+"] as const;
type Operator = (typeof OPERATORS)[number];

export interface Reference {
  readonly name: string;
  readonly operator?: Operator;
  readonly argument?: string;
}

/** Splits `${...}` content into name, operator and argument. Null for malformed content. */
export const parseBraced = (content: string): Reference | null => {
  let i = 0;
  if (!NAME_START.test(content[0] ?? "")) return null;
  while (i < content.length && NAME_CHAR.test(content[i]!)) i++;
  const name = content.slice(0, i);
  if (i === content.length) return { name };
  for (const op of OPERATORS) {
    if (content.startsWith(op, i)) {
      return { name, operator: op, argument: content.slice(i + op.length) };
    }
  }
  return null;
};

/** Interpolates `input`. Throws RequiredVariableError for an unset `:?`/`?` variable. */
export const interpolate = (input: string, lookup: Lookup): string => {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const c = input[i]!;
    if (c !== "$") {
      out += c;
      i++;
      continue;
    }
    const next = input[i + 1];
    if (next === "$") {
      out += "$";
      i += 2;
      continue;
    }
    if (next === "{") {
      const end = closingBrace(input, i + 2);
      const ref = end === -1 ? null : parseBraced(input.slice(i + 2, end));
      if (end === -1 || ref === null) {
        out += c;
        i++;
        continue;
      }
      out += resolve(ref, lookup);
      i = end + 1;
      continue;
    }
    if (next !== undefined && NAME_START.test(next)) {
      let j = i + 1;
      while (j < input.length && NAME_CHAR.test(input[j]!)) j++;
      out += lookup(input.slice(i + 1, j)) ?? "";
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
};

const ERROR_MESSAGE = /\b(required|must|please|set the|missing)\b/i;

/**
 * Coolify pre-fills a required variable with its `:?` argument (`${TZ:?UTC}`, Palworld's
 * dozens of `${X:?1.000000}`), so templates use it as "required, with this default". An
 * empty argument, or one that reads as an error message, stays a hard error.
 */
const required = (name: string, argument: string): string => {
  if (argument === "" || ERROR_MESSAGE.test(argument)) {
    throw new RequiredVariableError(name, argument);
  }
  return argument;
};

const resolve = (ref: Reference, lookup: Lookup): string => {
  const value = lookup(ref.name);
  const arg = () => interpolate(ref.argument ?? "", lookup);
  switch (ref.operator) {
    case undefined:
      return value ?? "";
    case ":-":
      return value === undefined || value === "" ? arg() : value;
    case "-":
      return value === undefined ? arg() : value;
    case ":?":
      return value === undefined || value === "" ? required(ref.name, arg()) : value;
    case "?":
      return value === undefined ? required(ref.name, arg()) : value;
    case ":+":
      return value === undefined || value === "" ? "" : arg();
    default:
      return value === undefined ? "" : arg();
  }
};

/** Calls `visit` for every reference in `input`, including those nested in defaults. */
const scan = (input: string, visit: (ref: Reference) => void): void => {
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== "$") continue;
    const next = input[i + 1];
    if (next === "$") {
      i++;
    } else if (next === "{") {
      const end = closingBrace(input, i + 2);
      const ref = end === -1 ? null : parseBraced(input.slice(i + 2, end));
      if (ref === null) continue;
      visit(ref);
      if (ref.argument !== undefined) scan(ref.argument, visit);
      i = end;
    } else if (next !== undefined && NAME_START.test(next)) {
      let j = i + 1;
      while (j < input.length && NAME_CHAR.test(input[j]!)) j++;
      visit({ name: input.slice(i + 1, j) });
      i = j - 1;
    }
  }
};

/** Variables that `${X:?}` / `${X?msg}` require and that have no usable default. */
export const requiredVariables = (input: string): ReadonlyArray<string> => {
  const names = new Set<string>();
  scan(input, (ref) => {
    if (ref.operator !== ":?" && ref.operator !== "?") return;
    const arg = ref.argument ?? "";
    if (arg === "" || ERROR_MESSAGE.test(arg)) names.add(ref.name);
  });
  return [...names];
};

/** Every variable name referenced in `input`, including inside defaults. */
export const references = (input: string): ReadonlyArray<string> => {
  const names: Array<string> = [];
  scan(input, (ref) => names.push(ref.name));
  return names;
};

/**
 * Coolify's `fillDockerComposeDefaultsForBareReferences`: a variable referenced both bare
 * (`${DB}`) and with exactly one distinct default (`${DB:-ghost}`) gets that default
 * everywhere, so services sharing it agree. Defaults containing `$` are left to Compose.
 */
export const bareReferenceDefaults = (text: string): ReadonlyMap<string, string> => {
  const bare = new Set<string>();
  const required = new Set<string>();
  const defaults = new Map<string, Set<string>>();
  scan(text, (ref) => {
    if (ref.operator === undefined) bare.add(ref.name);
    else if (ref.operator.includes("?")) required.add(ref.name);
    else if (ref.operator.includes("-")) {
      const set = defaults.get(ref.name) ?? new Set();
      set.add(ref.argument ?? "");
      defaults.set(ref.name, set);
    }
  });
  const out = new Map<string, string>();
  for (const [name, set] of defaults) {
    const only = [...set][0] ?? "";
    if (
      bare.has(name) &&
      !required.has(name) &&
      set.size === 1 &&
      only !== "" &&
      !only.includes("$")
    ) {
      out.set(name, only);
    }
  }
  return out;
};
