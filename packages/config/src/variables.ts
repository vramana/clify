import type { EnvVarSpec, ResolvedVariables, VariableContext } from "./types.ts";

/** Storage key of a generated value: a new `rotation` gets a new key, hence a new value. */
export const generatedKey = (name: string, rotation: number): string => `${name}#${rotation}`;

const resolveRef = (ref: string, context: VariableContext): string | undefined => {
  const [scope, ...rest] = ref.split(".");
  if (scope === "team" || scope === "environment") return context.shared(scope, rest.join("."));
  if (scope === "resource" && rest.length === 2) {
    const [key, field] = rest as [string, string];
    if (field === "internal_url" || field === "host" || field === "port") {
      return context.resourceRef(key, field);
    }
  }
  return undefined;
};

export const resolveVariables = (
  env: Readonly<Record<string, EnvVarSpec>>,
  context: VariableContext,
): ResolvedVariables => {
  const plain: Record<string, string> = {};
  const secret: Record<string, string> = {};
  const buildArgs: Record<string, string> = {};
  const generated: Record<string, string> = {};
  const missing: Array<string> = [];

  for (const name of Object.keys(env).sort()) {
    const spec = env[name]!;
    let value: string | undefined;
    switch (spec.kind) {
      case "value":
        value = spec.value;
        break;
      case "required":
        value = context.stored(name);
        break;
      case "generate": {
        const storageKey = generatedKey(name, spec.rotation);
        value = context.stored(storageKey);
        if (value === undefined) {
          value = context.generate(spec.generate, spec.length);
          generated[storageKey] = value;
        }
        break;
      }
      case "ref":
        value = resolveRef(spec.ref, context);
        break;
    }
    if (value === undefined) {
      missing.push(name);
      continue;
    }
    if (spec.buildtime) buildArgs[name] = value;
    if (spec.runtime) (spec.kind === "value" ? plain : secret)[name] = value;
  }
  return { env: plain, secretEnv: secret, buildArgs, generated, missing };
};
