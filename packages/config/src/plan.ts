import { canonicalJson, fingerprint } from "./fingerprint.ts";
import { DEFAULT_IMAGES } from "./resources.ts";
import type {
  AppliedResource,
  Change,
  DatabaseResource,
  Plan,
  ResolvedEnvironment,
  Resource,
} from "./types.ts";

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Arrays that are diffed per entry, by this identity field. */
const KEYED_ARRAYS: Readonly<Record<string, string>> = { storages: "name", files: "mountPath" };

/** Paths below which values are not descended into (variables are reported by name). */
const LEAF_DEPTH: Readonly<Record<string, number>> = { env: 1 };

const join = (path: string, key: string) => (path === "" ? key : `${path}.${key}`);

const diffInto = (a: unknown, b: unknown, path: string, depth: number, out: Array<string>) => {
  if (canonicalJson(a) === canonicalJson(b)) return;
  const root = path.split(".")[0] ?? "";
  const leaf = LEAF_DEPTH[root];
  if (leaf !== undefined && depth > leaf) {
    out.push(path);
    return;
  }
  const idField = depth === 1 ? KEYED_ARRAYS[path] : undefined;
  if (idField !== undefined && Array.isArray(a) && Array.isArray(b)) {
    const byId = (list: ReadonlyArray<unknown>) =>
      new Map(list.map((item) => [String(isRecord(item) ? item[idField] : item), item]));
    const left = byId(a);
    const right = byId(b);
    for (const id of [...new Set([...left.keys(), ...right.keys()])].sort()) {
      if (canonicalJson(left.get(id)) !== canonicalJson(right.get(id))) out.push(join(path, id));
    }
    return;
  }
  if (isRecord(a) && isRecord(b)) {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (key === "key") continue;
      diffInto(a[key], b[key], join(path, key), depth + 1, out);
    }
    return;
  }
  out.push(path === "" ? "spec" : path);
};

/** Changed field paths between two specs, e.g. ["domains", "env.API_KEY", "storages.data"]. */
export const diffFields = (a: Resource, b: Resource): ReadonlyArray<string> => {
  const out: Array<string> = [];
  diffInto(a, b, "", 0, out);
  return out;
};

/** Paths of variables and storages that `b` drops, which loses data or configuration. */
const removedFields = (a: Resource, b: Resource): ReadonlyArray<string> => {
  const out = Object.keys(a.env)
    .filter((k) => !(k in b.env))
    .map((k) => `env.${k}`);
  if (a.type !== "service" && b.type !== "service") {
    for (const s of a.storages) {
      if (!b.storages.some((t) => t.name === s.name)) out.push(`storages.${s.name}`);
    }
  }
  return out;
};

const imageOf = (r: DatabaseResource) => r.image ?? DEFAULT_IMAGES[r.type];

/** "docker.io/library/postgres:17-alpine" -> { repository: "docker.io/library/postgres", major: 17 }. */
export const parseImage = (image: string): { repository: string; major?: number } => {
  const withoutDigest = image.split("@")[0] ?? image;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.indexOf(":", lastSlash + 1);
  const repository = colon === -1 ? withoutDigest : withoutDigest.slice(0, colon);
  const tag = colon === -1 ? "latest" : withoutDigest.slice(colon + 1);
  const major = /^v?(\d+)/.exec(tag)?.[1];
  return {
    repository: normalizeRepository(repository),
    ...(major ? { major: Number(major) } : {}),
  };
};

const normalizeRepository = (repository: string): string => {
  const parts = repository.split("/");
  const first = parts[0] ?? "";
  const hasRegistry =
    parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
  const path = hasRegistry ? parts.slice(1) : parts;
  const registry = hasRegistry ? first : "docker.io";
  const full = registry === "docker.io" && path.length === 1 ? ["library", ...path] : path;
  return `${registry}/${full.join("/")}`;
};

/** A database whose image repository or major version changes can't keep its data files. */
const needsReplace = (a: Resource, b: Resource): boolean => {
  if (a.type !== b.type) return true;
  if (a.type === "postgresql" || a.type === "redis") {
    const before = parseImage(imageOf(a));
    const after = parseImage(imageOf(b as DatabaseResource));
    if (before.repository !== after.repository) return true;
    return before.major !== after.major;
  }
  return false;
};

const rank = (type: Resource["type"]): number =>
  type === "postgresql" || type === "redis" ? 0 : type === "service" ? 1 : 2;

export const planEnvironment = (
  applied: ReadonlyArray<AppliedResource>,
  next: ResolvedEnvironment,
): Plan => {
  const current = new Map(applied.map((a) => [a.key, a]));
  const renames: Array<Change> = [];
  const upserts: Array<{ change: Change; type: Resource["type"] }> = [];
  const removes: Array<{ change: Change; type: Resource["type"] }> = [];

  // Renames first: the applied resource continues under its new key, with its data.
  for (const { from, to } of next.moved) {
    const old = current.get(from);
    if (old === undefined || current.has(to) || next.resources[to] === undefined) continue;
    current.delete(from);
    current.set(to, { ...old, key: to });
    renames.push({ resourceKey: to, from, action: "rename", destructive: false, fields: ["key"] });
  }

  for (const key of Object.keys(next.resources).sort()) {
    const spec = next.resources[key]!;
    const old = current.get(key);
    if (old === undefined) {
      upserts.push({
        type: spec.type,
        change: { resourceKey: key, action: "create", destructive: false, fields: [] },
      });
      continue;
    }
    if (needsReplace(old.spec, spec)) {
      upserts.push({
        type: spec.type,
        change: {
          resourceKey: key,
          action: "replace",
          destructive: true,
          fields: old.spec.type === spec.type ? diffFields(old.spec, spec) : ["type"],
        },
      });
      continue;
    }
    if (old.fingerprint === fingerprint(spec)) continue;
    const fields = diffFields(old.spec, spec);
    // A stale stored fingerprint over an identical spec is not a change.
    if (fields.length === 0) continue;
    upserts.push({
      type: spec.type,
      change: {
        resourceKey: key,
        action: "update",
        destructive: removedFields(old.spec, spec).length > 0,
        fields,
      },
    });
  }

  for (const [key, old] of current) {
    if (next.resources[key] !== undefined) continue;
    removes.push({
      type: old.type,
      change: { resourceKey: key, action: "remove", destructive: true, fields: [] },
    });
  }

  // Databases before the apps that reference them; removals of apps before their databases.
  const byRank =
    (dir: 1 | -1) =>
    (
      a: { change: Change; type: Resource["type"] },
      b: { change: Change; type: Resource["type"] },
    ) =>
      dir * (rank(a.type) - rank(b.type)) || (a.change.resourceKey < b.change.resourceKey ? -1 : 1);
  const changes = [
    ...renames,
    ...upserts.sort(byRank(1)).map((u) => u.change),
    ...removes.sort(byRank(-1)).map((r) => r.change),
  ];
  return { changes, destructive: changes.some((c) => c.destructive) };
};
