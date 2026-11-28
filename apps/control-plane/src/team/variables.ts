/** Builds the synchronous `VariableContext` for @clify/config from decrypted stored values. */
import type { Resource, VariableContext } from "@clify/config";
import { Effect } from "effect";
import { decrypt } from "./common.ts";
import { Runtime, TeamContext } from "./services.ts";
import { variableKey, variablePurpose } from "./settings.ts";

export interface Connection {
  readonly host: string;
  readonly port: number;
  readonly internalUrl: string;
}

export const generatedPurpose = (
  linkId: string,
  environment: string,
  resourceKey: string,
  key: string,
) => ["gen", linkId, environment, resourceKey, key] as const;

export const connectionPurpose = (linkId: string, environment: string, resourceKey: string) =>
  ["conn", linkId, environment, resourceKey] as const;

/** Stored generated values of one resource, decrypted. */
export const loadGenerated = (linkId: string, environment: string, resourceKey: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const out: Record<string, string> = {};
    for (const [key, sealed] of Object.entries(store.generated(linkId, environment, resourceKey))) {
      out[key] = yield* decrypt(sealed, ...generatedPurpose(linkId, environment, resourceKey, key));
    }
    return out;
  });

export const loadConnection = (linkId: string, environment: string, resourceKey: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const row = store.connection(linkId, environment, resourceKey);
    if (!row) return undefined;
    const internalUrl = yield* decrypt(
      row.internalUrl,
      ...connectionPurpose(linkId, environment, resourceKey),
    );
    return { host: row.host, port: row.port, internalUrl } satisfies Connection;
  });

export interface ContextOptions {
  readonly linkId: string;
  readonly environment: string;
  readonly resourceKey: string;
  /** Resources of the environment being planned or applied. */
  readonly resources: Readonly<Record<string, Resource>>;
  /** Connections of databases lowered earlier in this apply (override stored ones). */
  readonly connections?: ReadonlyMap<string, Connection>;
  /** Plan mode: refs to databases of the environment resolve to a placeholder, generation is fake. */
  readonly planOnly: boolean;
}

export const variableContext = (options: ContextOptions) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const { linkId, environment, resourceKey } = options;

    const shared = new Map<string, string>();
    const own = new Map<string, string>();
    for (const row of store.variables()) {
      const k = variableKey(row);
      const relevant =
        (row.scope === "team" && k.linkId === "") ||
        (row.scope === "environment" && k.linkId === linkId && k.environment === environment) ||
        (row.scope === "resource" &&
          k.linkId === linkId &&
          k.environment === environment &&
          k.resourceKey === resourceKey);
      if (!relevant) continue;
      const value = yield* decrypt(row.value, ...variablePurpose(k));
      if (row.scope === "resource") own.set(row.key, value);
      else shared.set(`${row.scope}.${row.key}`, value);
    }
    const generated = yield* loadGenerated(linkId, environment, resourceKey);

    const connections = new Map<string, Connection>(options.connections ?? []);
    for (const [key, resource] of Object.entries(options.resources)) {
      if (connections.has(key)) continue;
      if (resource.type !== "postgresql" && resource.type !== "redis") continue;
      const stored = yield* loadConnection(linkId, environment, key);
      if (stored) connections.set(key, stored);
      else if (options.planOnly) {
        connections.set(key, { host: key, port: 0, internalUrl: "<planned>" });
      }
    }

    const context: VariableContext = {
      shared: (scope, key) => shared.get(`${scope}.${key}`),
      stored: (key) => own.get(key) ?? generated[key],
      resourceRef: (key, field) => {
        const connection = connections.get(key);
        if (connection) {
          if (field === "host") return connection.host;
          if (field === "port") return String(connection.port);
          return connection.internalUrl;
        }
        const target = options.resources[key];
        if (target?.type === "application") {
          const port = target.exposes[0];
          if (field === "host") return key;
          if (port === undefined) return undefined;
          return field === "port" ? String(port) : `http://${key}:${port}`;
        }
        return undefined;
      },
      generate: (kind, length) => (options.planOnly ? "<generated>" : runtime.random(kind, length)),
    };
    return context;
  });
