import { Schema } from "effect";
import { errorMessage, errorsFor, type FormState, type Page, render, value } from "../context.ts";
import {
  checkbox,
  decodeWith,
  type Decoded,
  type FieldErrors,
  type FormInput,
  matching,
  readForm,
  text,
} from "../forms.ts";
import { html } from "../html.ts";
import { badge, confirmAction, field, formError, postButton, redirect, table } from "../layout.ts";

const httpsUrl = (message: string) =>
  matching(/^https:\/\/[^\s/?#]+\.[^\s/?#]+(\/\S*)?$/, message, 2000);

const Cloudflare = Schema.Struct({
  apiToken: text("Paste a Cloudflare API token with Tunnel and DNS edit permissions.", 400),
  accountId: matching(
    /^[0-9a-f]{32}$/,
    "Enter the 32-character account ID shown in the Cloudflare dashboard sidebar.",
  ),
});

const S3 = Schema.Struct({
  name: matching(
    /^[a-z0-9][a-z0-9-]{0,62}$/,
    "Use lowercase letters, digits and '-', for example offsite.",
  ),
  endpoint: httpsUrl(
    "Enter the S3 endpoint as an https:// URL, for example https://s3.eu-west-1.amazonaws.com.",
  ),
  region: text("Enter the region, for example us-east-1 (use auto for Cloudflare R2).", 64),
  bucket: matching(
    /^[a-z0-9][a-z0-9.-]{1,62}$/,
    "Enter the bucket name (lowercase, 3-63 characters).",
  ),
  accessKeyId: text("Enter the access key ID.", 256),
  secretAccessKey: text("Enter the secret access key.", 256),
  pathStyle: checkbox,
});

const Webhook = Schema.Struct({
  url: httpsUrl("Enter an https:// URL that accepts JSON POST requests."),
});

/** age X25519 recipient: "age1" + 58 bech32 characters. */
const BackupKey = Schema.Struct({
  publicKey: matching(
    /^age1[02-9ac-hj-np-z]{58}$/,
    'Enter an age public key: 62 characters starting with "age1". Generate one with age-keygen.',
  ),
});

const DeleteStorage = Schema.Struct({ name: text("Choose a storage to delete.", 63) });

const decoders = {
  cloudflare: decodeWith(Cloudflare),
  s3: decodeWith(S3),
  webhook: decodeWith(Webhook),
  backupKey: decodeWith(BackupKey),
  deleteStorage: decodeWith(DeleteStorage),
};

export const settingsView = async (
  page: Page,
  state: FormState = {},
  status = 200,
): Promise<Response> => {
  const s = await page.team.settings();
  const owner = page.user.role === "owner";
  const v = (form: string, name: string) => value(state, form, name);

  const cfErrors = errorsFor(state, "cloudflare");
  const cloudflare = html`<section>
    <h2>Cloudflare</h2>
    <p>
      ${
        s.cloudflare.configured
          ? html`${badge("configured", "ok")} Account <code>${s.cloudflare.accountId ?? ""}</code>.`
          : html`${badge("not configured", "warn")} Servers can't get a tunnel until this is set.`
      }
    </p>
    ${
      owner &&
      html`<form method="post" action="/settings/cloudflare">
          ${formError(cfErrors)}
          ${field({
            label: "API token",
            name: "apiToken",
            type: "password",
            errors: cfErrors,
            hint: s.cloudflare.configured ? "Saving replaces the current token." : undefined,
          })}
          ${field({
            label: "Account ID",
            name: "accountId",
            value: v("cloudflare", "accountId") ?? s.cloudflare.accountId,
            errors: cfErrors,
          })}
          <div class="actions"><button type="submit">Save Cloudflare credentials</button></div>
        </form>
        ${
          s.cloudflare.configured &&
          html`<div class="actions">
            ${confirmAction(
              "Remove credentials…",
              "Remove the Cloudflare token? New servers and domains can't be set up until you add one again.",
              "/settings/cloudflare/remove",
              "Remove Cloudflare credentials",
            )}
          </div>`
        }`
    }
  </section>`;

  const s3Errors = errorsFor(state, "s3");
  const storages = html`<section>
    <h2>S3 storages</h2>
    ${table(
      ["Name", "Bucket", "Endpoint", ...(owner ? [""] : [])],
      s.s3Storages.map(
        (st) =>
          html`<tr>
            <td><strong>${st.name}</strong></td>
            <td><code>${st.bucket}</code></td>
            <td><code>${st.endpoint}</code></td>
            ${
              owner &&
              html`<td>
                ${confirmAction(
                  "Delete…",
                  html`Delete <strong>${st.name}</strong>? Backups that use it stop until you choose
                    another storage. Objects already in the bucket are kept.`,
                  "/settings/s3/delete",
                  "Delete storage",
                  { name: st.name },
                )}
              </td>`
            }
          </tr>`,
      ),
      "No S3 storages yet. Backups need one.",
    )}
    ${
      owner &&
      html`<h2>Add S3 storage</h2>
        <p class="hint">
          Use a key that can only upload (PutObject). Restores ask for read credentials at restore
          time.
        </p>
        <form method="post" action="/settings/s3">
          ${formError(s3Errors)}
          ${field({ label: "Name", name: "name", value: v("s3", "name"), errors: s3Errors })}
          ${field({
            label: "Endpoint",
            name: "endpoint",
            type: "url",
            value: v("s3", "endpoint"),
            errors: s3Errors,
            placeholder: "https://s3.us-east-1.amazonaws.com",
          })}
          ${field({ label: "Region", name: "region", value: v("s3", "region"), errors: s3Errors })}
          ${field({ label: "Bucket", name: "bucket", value: v("s3", "bucket"), errors: s3Errors })}
          ${field({
            label: "Access key ID",
            name: "accessKeyId",
            value: v("s3", "accessKeyId"),
            errors: s3Errors,
          })}
          ${field({
            label: "Secret access key",
            name: "secretAccessKey",
            type: "password",
            errors: s3Errors,
          })}
          <label class="check"
            ><input
              type="checkbox"
              name="pathStyle"
              ${v("s3", "pathStyle") === "on" && "checked"}
            />
            Use path-style URLs (needed by MinIO and some other providers)</label
          >
          <div class="actions"><button type="submit">Add storage</button></div>
        </form>`
    }
  </section>`;

  const whErrors = errorsFor(state, "webhook");
  const webhook = html`<section>
    <h2>Alert webhook</h2>
    <p>
      ${
        s.alertWebhookConfigured
          ? html`${badge("configured", "ok")} Failed deploys, backups and offline servers are posted
            to it.`
          : html`${badge("not configured")} No alerts are sent.`
      }
    </p>
    ${
      owner &&
      html`<form method="post" action="/settings/webhook">
          ${formError(whErrors)}
          ${field({
            label: "Webhook URL",
            name: "url",
            type: "url",
            value: v("webhook", "url"),
            errors: whErrors,
            hint: s.alertWebhookConfigured ? "Saving replaces the current URL." : undefined,
          })}
          <div class="actions"><button type="submit">Save webhook</button></div>
        </form>
        ${
          s.alertWebhookConfigured &&
          html`<div class="actions">
            ${postButton("/settings/webhook/remove", "Remove webhook", { cls: "secondary" })}
          </div>`
        }`
    }
  </section>`;

  const keyErrors = errorsFor(state, "backupKey");
  const backupKey = html`<section>
    <h2>Backup encryption key</h2>
    <p>
      ${
        s.backupPublicKey
          ? html`Backups are encrypted to <code>${s.backupPublicKey}</code>.`
          : html`${badge("not configured", "warn")} Backups can't run until a public key is set.`
      }
    </p>
    ${
      owner &&
      html`<p class="hint">
          Keep the matching private key (age identity) offline. clify never stores it; you paste it
          only when restoring.
        </p>
        <form method="post" action="/settings/backup-key">
          ${formError(keyErrors)}
          ${field({
            label: "age public key",
            name: "publicKey",
            value: v("backupKey", "publicKey"),
            errors: keyErrors,
            placeholder: "age1…",
          })}
          <div class="actions"><button type="submit">Save public key</button></div>
        </form>`
    }
  </section>`;

  const passkeys = html`<section data-auth>
    <h2>Your passkeys</h2>
    <p>Add a passkey on another device so you can still sign in if you lose this one.</p>
    <p class="flash" data-status role="status" hidden></p>
    <button type="button" class="secondary" data-add-passkey>Add passkey</button>
  </section>`;

  return render(page, "Settings", html`${cloudflare}${storages}${webhook}${backupKey}${passkeys}`, {
    status,
  });
};

type Form = keyof typeof decoders;

/** Decodes the post for `form`; on failure re-renders the page with errors. */
const handle = async <A>(
  page: Page,
  form: Form,
  decode: (input: unknown) => Decoded<A>,
  apply: (value: A) => Promise<void>,
  flash: string,
): Promise<Response> => {
  const input: FormInput = await readForm(page.request);
  const failed = (errors: FieldErrors, status: number) =>
    settingsView(page, { form, errors, values: input }, status);
  const decoded = decode(input);
  if (!decoded.ok) return failed(decoded.errors, 422);
  try {
    await apply(decoded.value);
  } catch (err) {
    return failed({ _form: errorMessage(err) }, 400);
  }
  return redirect(`/settings?flash=${flash}`);
};

export const saveCloudflare = (page: Page) =>
  handle(
    page,
    "cloudflare",
    decoders.cloudflare,
    (v) => page.team.setCloudflare(v),
    "cloudflare-saved",
  );

export const removeCloudflare = async (page: Page): Promise<Response> => {
  await page.team.setCloudflare(null);
  return redirect("/settings?flash=cloudflare-removed");
};

export const saveS3 = (page: Page) =>
  handle(
    page,
    "s3",
    decoders.s3,
    ({ pathStyle, ...rest }) => page.team.setS3Storage({ ...rest, pathStyle: pathStyle === "on" }),
    "storage-saved",
  );

export const deleteS3 = (page: Page) =>
  handle(
    page,
    "deleteStorage",
    decoders.deleteStorage,
    (v) => page.team.deleteS3Storage(v.name),
    "storage-deleted",
  );

export const saveWebhook = (page: Page) =>
  handle(
    page,
    "webhook",
    decoders.webhook,
    (v) => page.team.setAlertWebhook(v.url),
    "webhook-saved",
  );

export const removeWebhook = async (page: Page): Promise<Response> => {
  await page.team.setAlertWebhook(null);
  return redirect("/settings?flash=webhook-removed");
};

export const saveBackupKey = (page: Page) =>
  handle(
    page,
    "backupKey",
    decoders.backupKey,
    (v) => page.team.setBackupPublicKey(v.publicKey),
    "backup-key-saved",
  );
