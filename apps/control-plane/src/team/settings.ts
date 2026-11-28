/** Team settings: Cloudflare, S3 storages, alert webhook, backup key and variables. */
import type { EnvVarSpec, Resource } from "@clify/config";
import { Effect } from "effect";
import type { S3StorageInput, TeamSettings, VariableInfo, VariableScope } from "../contracts.ts";
import { validateWebhookUrl } from "../lib/alerts.ts";
import { KV, decrypt, encrypt, type TeamEffect } from "./common.ts";
import { TeamContext, teamError } from "./services.ts";

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

const polymod = (values: number[]): number => {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i] as number;
  }
  return chk >>> 0;
};

/** An age X25519 recipient: bech32, hrp "age", 32-byte key, valid checksum. */
export const isAgeRecipient = (value: string): boolean => {
  const lower = value.toLowerCase();
  if (value !== lower && value !== value.toUpperCase()) return false;
  if (!/^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/.test(lower)) return false;
  const hrp = "age";
  const data = [...lower.slice(4)].map((c) => BECH32.indexOf(c));
  const expanded = [
    ...[...hrp].map((c) => c.charCodeAt(0) >> 5),
    0,
    ...[...hrp].map((c) => c.charCodeAt(0) & 31),
  ];
  return polymod([...expanded, ...data]) === 1;
};

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const setCloudflare = (input: { apiToken: string; accountId: string } | null) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    if (input === null) {
      store.set(KV.cloudflare, null);
      store.set(KV.cloudflareAccount, null);
      return;
    }
    const accountId = input.accountId.trim();
    if (!/^[0-9a-f]{32}$/i.test(accountId)) {
      return yield* teamError("Cloudflare account id must be 32 hexadecimal characters");
    }
    if (input.apiToken.trim() === "") return yield* teamError("Cloudflare API token is empty");
    const sealed = yield* encrypt(input.apiToken.trim(), "cloudflare");
    store.set(KV.cloudflare, sealed);
    store.set(KV.cloudflareAccount, accountId.toLowerCase());
  });

export const setS3Storage = (input: S3StorageInput) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.name)) {
      return yield* teamError("S3 storage name must be 1-64 letters, digits, '.', '_' or '-'");
    }
    try {
      if (new URL(input.endpoint).protocol !== "https:") throw new Error();
    } catch {
      return yield* teamError("S3 endpoint must be an https URL");
    }
    for (const [field, value] of [
      ["region", input.region],
      ["bucket", input.bucket],
      ["access key id", input.accessKeyId],
      ["secret access key", input.secretAccessKey],
    ] as const) {
      if (value.trim() === "") return yield* teamError(`S3 ${field} is empty`);
    }
    const secret = yield* encrypt(input.secretAccessKey, "s3", input.name);
    store.putS3Storage({
      name: input.name,
      endpoint: input.endpoint,
      region: input.region,
      bucket: input.bucket,
      accessKeyId: input.accessKeyId,
      secret,
      pathStyle: input.pathStyle,
    });
  });

export const deleteS3Storage = (name: string) =>
  Effect.map(TeamContext, ({ store }) => store.deleteS3Storage(name));

export const s3Target = (name: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const s3 = store.s3Storages().find((s) => s.name === name);
    if (!s3) return yield* teamError(`S3 storage "${name}" does not exist in this team`);
    const secretAccessKey = yield* decrypt(s3.secret, "s3", s3.name);
    return {
      endpoint: s3.endpoint,
      region: s3.region,
      bucket: s3.bucket,
      accessKeyId: s3.accessKeyId,
      secretAccessKey,
      pathStyle: s3.pathStyle,
    };
  });

export const setAlertWebhook = (url: string | null) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    if (url === null) {
      store.set(KV.alertWebhook, null);
      return;
    }
    const invalid = validateWebhookUrl(url);
    if (invalid) return yield* teamError(invalid);
    store.set(KV.alertWebhook, yield* encrypt(url, "alert-webhook"));
  });

export const setBackupPublicKey = (key: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const trimmed = key.trim();
    if (!isAgeRecipient(trimmed)) {
      return yield* teamError("backup key must be an age X25519 public key (age1…)");
    }
    store.set(KV.backupKey, trimmed.toLowerCase());
  });

export const settings: TeamEffect<TeamSettings> = Effect.map(TeamContext, ({ store }) => {
  const accountId = store.get(KV.cloudflareAccount);
  const backupPublicKey = store.get(KV.backupKey);
  return {
    cloudflare: {
      configured: store.get(KV.cloudflare) !== undefined,
      ...(accountId === undefined ? {} : { accountId }),
    },
    s3Storages: store
      .s3Storages()
      .map((s) => ({ name: s.name, bucket: s.bucket, endpoint: s.endpoint })),
    alertWebhookConfigured: store.get(KV.alertWebhook) !== undefined,
    ...(backupPublicKey === undefined ? {} : { backupPublicKey }),
  };
});

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

export interface VariableInput {
  readonly scope: VariableScope;
  readonly linkId?: string;
  readonly environment?: string;
  readonly resourceKey?: string;
  readonly key: string;
  readonly value: string | null;
}

/** Normalized row key: unused parts are "". */
export const variableKey = (input: Omit<VariableInput, "value">) => ({
  scope: input.scope,
  linkId: input.scope === "team" ? "" : (input.linkId ?? ""),
  environment: input.scope === "team" ? "" : (input.environment ?? ""),
  resourceKey: input.scope === "resource" ? (input.resourceKey ?? "") : "",
  key: input.key,
});

export const variablePurpose = (k: ReturnType<typeof variableKey>) =>
  ["var", k.scope, k.linkId, k.environment, k.resourceKey, k.key] as const;

export const writeVariable = (input: VariableInput) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    if (!ENV_KEY.test(input.key)) return yield* teamError(`invalid variable name "${input.key}"`);
    const k = variableKey(input);
    if (k.scope !== "team") {
      if (!store.link(k.linkId)) return yield* teamError("unknown link for this variable");
      if (k.environment === "") return yield* teamError("environment is required for this scope");
    }
    if (k.scope === "resource" && k.resourceKey === "") {
      return yield* teamError("resourceKey is required for resource variables");
    }
    const value = input.value === null ? null : yield* encrypt(input.value, ...variablePurpose(k));
    store.setVariable(k.scope, k.linkId, k.environment, k.resourceKey, k.key, value);
  });

export const readVariable = (input: Omit<VariableInput, "value">) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const k = variableKey(input);
    const sealed = store.variable(k.scope, k.linkId, k.environment, k.resourceKey, k.key);
    if (sealed === undefined) return undefined;
    return yield* decrypt(sealed, ...variablePurpose(k));
  });

const envOf = (resource: Resource): Readonly<Record<string, EnvVarSpec>> => resource.env;

export const listVariables: TeamEffect<ReadonlyArray<VariableInfo>> = Effect.map(
  TeamContext,
  ({ store }) => {
    const out = new Map<string, VariableInfo>();
    const id = (v: VariableInfo) =>
      [v.scope, v.linkId ?? "", v.environment ?? "", v.resourceKey ?? "", v.key].join("\u0000");
    for (const v of store.variables()) {
      const info: VariableInfo = {
        scope: v.scope,
        ...(v.scope === "team" ? {} : { linkId: v.linkId, environment: v.environment }),
        ...(v.scope === "resource" ? { resourceKey: v.resourceKey } : {}),
        key: v.key,
        isSet: true,
        required: false,
      };
      out.set(id(info), info);
    }
    // Variables the latest config of each environment asks for.
    for (const revision of store.latestRevisionPerEnvironment()) {
      for (const resource of Object.values(revision.resolved.resources)) {
        for (const [key, spec] of Object.entries(envOf(resource))) {
          let info: VariableInfo | undefined;
          if (spec.kind === "required") {
            info = {
              scope: "resource",
              linkId: revision.linkId,
              environment: revision.environment,
              resourceKey: resource.key,
              key,
              isSet: false,
              required: true,
            };
          } else if (spec.kind === "ref") {
            const [scope, name] = spec.ref.split(".");
            if (scope === "team" && name) {
              info = { scope: "team", key: name, isSet: false, required: true };
            } else if (scope === "environment" && name) {
              info = {
                scope: "environment",
                linkId: revision.linkId,
                environment: revision.environment,
                key: name,
                isSet: false,
                required: true,
              };
            }
          }
          if (!info) continue;
          if (!out.has(id(info))) out.set(id(info), info);
        }
      }
    }
    return [...out.values()];
  },
);
