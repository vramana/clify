/** GitHub webhook signature check and payload decoding. */
import { Result, Schema } from "effect";
import type { PullRequestEvent, PushEvent } from "../contracts.ts";
import { hmacSha256Hex, timingSafeEqual } from "../lib/crypto.ts";

/** Checks `X-Hub-Signature-256: sha256=<hex>` against the raw body. */
export const verifyWebhookSignature = async (
  secret: string,
  body: string,
  header: string | null | undefined,
): Promise<boolean> => {
  if (!header?.startsWith("sha256=")) return false;
  const expected = `sha256=${await hmacSha256Hex(secret, body)}`;
  return timingSafeEqual(expected, header.toLowerCase());
};

const Installation = Schema.Struct({ id: Schema.Int });
const Repository = Schema.Struct({ full_name: Schema.String });

const PushPayload = Schema.Struct({
  ref: Schema.String,
  before: Schema.String,
  after: Schema.String,
  deleted: Schema.Boolean,
  repository: Repository,
  installation: Schema.optionalKey(Installation),
});

const PullRequestPayload = Schema.Struct({
  action: Schema.String,
  number: Schema.Int,
  repository: Repository,
  installation: Schema.optionalKey(Installation),
  pull_request: Schema.Struct({
    head: Schema.Struct({ sha: Schema.String, repo: Schema.NullOr(Repository) }),
    base: Schema.Struct({ ref: Schema.String, repo: Repository }),
  }),
});

const InstallationPayload = Schema.Struct({
  action: Schema.String,
  installation: Schema.Struct({
    id: Schema.Int,
    account: Schema.Struct({ login: Schema.String }),
  }),
});

export type WebhookEvent =
  | { readonly kind: "push"; readonly event: PushEvent }
  | { readonly kind: "pull_request"; readonly event: PullRequestEvent }
  | {
      readonly kind: "installation";
      readonly action: "upsert" | "delete";
      readonly installationId: number;
      readonly account: string;
    }
  | { readonly kind: "ignored"; readonly reason: string };

export type ParsedWebhook = Result.Result<WebhookEvent, string>;

const ignored = (reason: string): ParsedWebhook => Result.succeed({ kind: "ignored", reason });

const decode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, payload: unknown) =>
  Result.mapError(
    Schema.decodeUnknownResult(schema)(payload),
    (error) => `invalid payload: ${error.message}`,
  );

const PR_ACTIONS = new Set(["opened", "synchronize", "reopened"]);

/** `event` is the `X-GitHub-Event` header. Failure means a malformed payload (HTTP 400). */
export const parseWebhook = (event: string, payload: unknown): ParsedWebhook => {
  switch (event) {
    case "push":
      return Result.flatMap(decode(PushPayload, payload), (push): ParsedWebhook => {
        if (!push.installation) return ignored("no installation");
        if (!push.ref.startsWith("refs/heads/")) return ignored("not a branch");
        if (push.deleted) return ignored("branch deleted");
        return Result.succeed({
          kind: "push",
          event: {
            installationId: push.installation.id,
            repository: push.repository.full_name,
            branch: push.ref.slice("refs/heads/".length),
            after: push.after,
            before: push.before,
            deleted: push.deleted,
          },
        });
      });
    case "pull_request":
      return Result.flatMap(decode(PullRequestPayload, payload), (pr): ParsedWebhook => {
        if (!pr.installation) return ignored("no installation");
        if (!PR_ACTIONS.has(pr.action)) return ignored(`action ${pr.action}`);
        const head = pr.pull_request.head;
        if (head.repo?.full_name !== pr.repository.full_name) return ignored("fork");
        return Result.succeed({
          kind: "pull_request",
          event: {
            installationId: pr.installation.id,
            repository: pr.repository.full_name,
            number: pr.number,
            headSha: head.sha,
            baseBranch: pr.pull_request.base.ref,
            action: pr.action as PullRequestEvent["action"],
          },
        });
      });
    case "installation":
    case "installation_repositories":
      return Result.flatMap(decode(InstallationPayload, payload), (body): ParsedWebhook => {
        const action =
          event === "installation_repositories" || body.action === "created"
            ? "upsert"
            : body.action === "deleted"
              ? "delete"
              : undefined;
        if (!action) return ignored(`action ${body.action}`);
        return Result.succeed({
          kind: "installation",
          action,
          installationId: body.installation.id,
          account: body.installation.account.login,
        });
      });
    default:
      return ignored(`event ${event}`);
  }
};
