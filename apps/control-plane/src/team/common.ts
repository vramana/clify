/** Helpers shared by the TeamDO modules: secrets, naming, alerts, Cloudflare credentials. */
import { Name } from "@clify/protocol";
import { Effect, Schema } from "effect";
import type { Cloudflare as CloudflareService, CloudflareCredentials } from "../lib/cloudflare.ts";
import { Cloudflare } from "../lib/cloudflare.ts";
import type { Github } from "../lib/github.ts";
import { postAlert } from "../lib/alerts.ts";
import {
  type ConfigLib,
  type Directory,
  Runtime,
  type Servers,
  TeamContext,
  type TeamError,
  type TemplatesLib,
  teamError,
} from "./services.ts";

export type TeamServices =
  | TeamContext
  | Runtime
  | Directory
  | Servers
  | ConfigLib
  | TemplatesLib
  | Github
  | CloudflareService;

export type TeamEffect<A> = Effect.Effect<A, TeamError, TeamServices>;

export const KV = {
  teamId: "team_id",
  name: "team_name",
  cloudflare: "cloudflare",
  cloudflareAccount: "cloudflare_account",
  alertWebhook: "alert_webhook",
  backupKey: "backup_public_key",
  templatesFetchedAt: "templates_fetched_at",
  templatesFailedAt: "templates_failed_at",
  defaultBranch: (repository: string) => `default_branch:${repository}`,
} as const;

export const teamId = Effect.map(TeamContext, (c) => c.store.get(KV.teamId) ?? "");

/** Purpose-bound additional data for every secret the TeamDO stores. */
export const aad = (team: string, ...purpose: ReadonlyArray<string>): string =>
  ["team", team, ...purpose].join(":");

export const encrypt = (plaintext: string, ...purpose: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { box } = yield* TeamContext;
    const team = yield* teamId;
    return yield* Effect.tryPromise({
      try: () => box.encrypt(plaintext, aad(team, ...purpose)),
      catch: () => teamError("could not encrypt a secret"),
    });
  });

export const decrypt = (ciphertext: string, ...purpose: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { box } = yield* TeamContext;
    const team = yield* teamId;
    return yield* Effect.tryPromise({
      try: () => box.decrypt(ciphertext, aad(team, ...purpose)),
      catch: () => teamError(`could not decrypt a stored secret (${purpose[0] ?? "secret"})`),
    });
  });

const toName = Schema.decodeUnknownSync(Name);

/** Lowercase, `[a-z0-9-]`, starts with a letter or digit, at most 63 characters. */
export const sanitizeName = (value: string): Name => {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return toName(cleaned === "" ? "x" : cleaned);
};

export const groupIdFor = (resourceKey: string, environment: string): Name =>
  sanitizeName(`${resourceKey}-${environment}`);

/** Short, stable id of a link for network names: the first 8 characters after the prefix. */
export const linkShortId = (linkId: string): string => (linkId.split("_")[1] ?? linkId).slice(0, 8);

export const envNetworkFor = (linkId: string, environment: string): Name =>
  sanitizeName(`env-${linkShortId(linkId)}-${environment}`);

export const asName = (value: string): Name => toName(value);

export const cloudflareCredentials: Effect.Effect<
  CloudflareCredentials | null,
  TeamError,
  TeamContext
> = Effect.gen(function* () {
  const { store } = yield* TeamContext;
  const sealed = store.get(KV.cloudflare);
  const accountId = store.get(KV.cloudflareAccount);
  if (sealed === undefined || accountId === undefined) return null;
  const apiToken = yield* decrypt(sealed, "cloudflare");
  return { apiToken, accountId };
});

export const requireCloudflare = Effect.flatMap(cloudflareCredentials, (creds) =>
  creds === null
    ? Effect.fail(
        teamError(
          "Cloudflare is not configured for this team: add an API token and account id under Integrations first",
        ),
      )
    : Effect.succeed(creds),
);

export const cloudflareCall = <A, E extends { message: string }>(
  f: (cf: CloudflareService["Service"]) => Effect.Effect<A, E>,
) => Effect.flatMap(Cloudflare, (cf) => f(cf).pipe(Effect.mapError((e) => teamError(e.message))));

/** Best-effort alert. Messages never carry variable values or command output. */
export const alert = (message: string) =>
  Effect.gen(function* () {
    const { store } = yield* TeamContext;
    const runtime = yield* Runtime;
    const sealed = store.get(KV.alertWebhook);
    if (sealed === undefined) return;
    const url = yield* decrypt(sealed, "alert-webhook");
    const name = store.get(KV.name);
    yield* postAlert(runtime.fetch, url, name ? `[${name}] ${message}` : message);
  }).pipe(Effect.ignore);

export const jsonOr = <A>(text: string | undefined, fallback: A): A => {
  if (text === undefined) return fallback;
  try {
    return JSON.parse(text) as A;
  } catch {
    return fallback;
  }
};
