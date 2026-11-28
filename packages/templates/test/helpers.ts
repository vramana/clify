import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Group, type Name } from "@clify/protocol";
import { Effect, Result, Schema } from "effect";
import {
  type CompiledService,
  type CompileServiceInput,
  compileService,
  parseCatalog,
  type TemplateEntry,
} from "../src/index.ts";

const root = join(import.meta.dir, "..", "..", "..");

let cached: ReadonlyMap<string, TemplateEntry> | undefined;
export const catalog = (): ReadonlyMap<string, TemplateEntry> => {
  cached ??= Effect.runSync(
    parseCatalog(
      JSON.parse(readFileSync(join(root, "docs/upstream/service-templates.json"), "utf8")),
    ),
  );
  return cached;
};

export const template = (slug: string): TemplateEntry => {
  const entry = catalog().get(slug);
  if (entry === undefined) throw new Error(`no template ${slug}`);
  return entry;
};

export const fixture = (name: string): string =>
  readFileSync(join(import.meta.dir, "fixtures", name), "utf8");

/** Deterministic `generate`: `<kind><length>` repeated to `length` characters. */
export const fakeGenerate = (kind: string, length: number): string => {
  const alphabet = kind === "hex" ? "0123456789abcdef" : `${kind}X`;
  let s = "";
  for (let i = 0; s.length < length; i++) s += alphabet[i % alphabet.length];
  return s;
};

export const name = (s: string) => s as Name;

export const input = (
  compose: string,
  overrides: Partial<CompileServiceInput> = {},
): CompileServiceInput => ({
  groupId: name("svc-prod"),
  resourceKey: name("svc"),
  envNetwork: name("env-prod"),
  revision: "rev_1",
  compose,
  stored: {},
  domains: {},
  env: {},
  secretEnv: {},
  memory: { defaultMb: 256, perService: {} },
  hostPort: (_service, port) => 20000 + (port % 10000),
  generate: fakeGenerate,
  ...overrides,
});

/** Compile output with protocol brands erased, so tests compare against plain literals. */
export type Plain = Omit<CompiledService, "group"> & { readonly group: typeof Group.Encoded };

export const compile = (i: CompileServiceInput): Plain => Effect.runSync(compileService(i));

export const compileError = (i: CompileServiceInput): string => {
  const r = Effect.runSync(Effect.result(compileService(i)));
  if (Result.isSuccess(r)) throw new Error("expected compileService to fail");
  return r.failure.message;
};

export const container = (c: Plain, n: string) => {
  const found = c.group.containers.find((x) => x.name === n);
  if (found === undefined) throw new Error(`no container ${n}`);
  return found;
};

const encodeGroup = Schema.encodeUnknownSync(Group);
const decodeGroup = Schema.decodeUnknownSync(Group);

/** Round-trips through JSON and the protocol schema, as the agent will receive it. */
export const assertValidGroup = (g: Group | typeof Group.Encoded): void => {
  decodeGroup(JSON.parse(JSON.stringify(encodeGroup(g))));
};
