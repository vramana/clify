/** User-set variables, sealed. Keys are normalized by the caller: unused parts are "". */
import type { VariableScope } from "../../contracts.ts";
import type { Storage } from "../../lib/sql.ts";
import { rows, run, str } from "./schema.ts";

export interface VariableKey {
  readonly scope: VariableScope;
  readonly linkId: string;
  readonly environment: string;
  readonly resourceKey: string;
  readonly key: string;
}

export interface VariableStore {
  /** Sealed value, or undefined when not set. */
  get(k: VariableKey): string | undefined;
  /** Every variable with its sealed value. */
  list(): Array<VariableKey & { readonly value: string }>;
  /** `null` deletes. */
  set(k: VariableKey, sealed: string | null): void;
  forgetLink(linkId: string): void;
}

const WHERE =
  "WHERE scope = ? AND link_id = ? AND environment = ? AND resource_key = ? AND key = ?";
const parts = (k: VariableKey) => [k.scope, k.linkId, k.environment, k.resourceKey, k.key] as const;

export const makeVariableStore = (storage: Storage): VariableStore => ({
  get: (k) =>
    rows<{ value: string }>(storage, `SELECT value FROM variables ${WHERE}`, ...parts(k))[0]?.value,
  list: () =>
    rows(
      storage,
      "SELECT * FROM variables ORDER BY scope, link_id, environment, resource_key, key",
    ).map((r) => ({
      scope: str(r.scope) as VariableScope,
      linkId: str(r.link_id),
      environment: str(r.environment),
      resourceKey: str(r.resource_key),
      key: str(r.key),
      value: str(r.value),
    })),
  set: (k, sealed) => {
    if (sealed === null) run(storage, `DELETE FROM variables ${WHERE}`, ...parts(k));
    else {
      run(
        storage,
        "INSERT OR REPLACE INTO variables (scope, link_id, environment, resource_key, key, value) VALUES (?, ?, ?, ?, ?, ?)",
        ...parts(k),
        sealed,
      );
    }
  },
  forgetLink: (linkId) => run(storage, "DELETE FROM variables WHERE link_id = ?", linkId),
});
