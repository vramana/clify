import { Schema } from "effect";
import { errorMessage, errorsFor, type FormState, type Page, render } from "../context.ts";
import { decodeWith, readForm } from "../forms.ts";
import { html, safeHref } from "../html.ts";
import { badge, confirmAction, formError, redirect, table, textarea } from "../layout.ts";

const PEM_MESSAGE =
  "Paste the whole .pem file GitHub downloaded, from -----BEGIN to -----END, including both lines.";

const PrivateKey = Schema.Struct({
  privateKeyPem: Schema.Trim.check(
    Schema.isPattern(
      /^-----BEGIN (RSA )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END (RSA )?PRIVATE KEY-----$/,
      { message: PEM_MESSAGE },
    ),
    Schema.isMaxLength(16384, { message: PEM_MESSAGE }),
  ).annotateKey({ messageMissingKey: PEM_MESSAGE }),
});
const decodeKey = decodeWith(PrivateKey);

export const githubView = async (
  page: Page,
  state: FormState = {},
  status = 200,
): Promise<Response> => {
  const app = await page.directory.githubAppStatus();
  if (!app.configured) {
    return render(
      page,
      "GitHub",
      html`<section>
        <p>${badge("not configured", "warn")} No GitHub App is connected to this clify install.</p>
        <p>
          clify creates a private GitHub App for you. GitHub asks you to confirm, then sends you
          back here.
        </p>
        <p><a class="button" href="/github/setup">Create GitHub App</a></p>
      </section>`,
      { status },
    );
  }
  const installations = await page.directory.listInstallations(page.user.teamId);
  const errors = errorsFor(state, "key");
  return render(
    page,
    "GitHub",
    html`<section>
        <h2>GitHub App</h2>
        <p>
          ${badge("configured", "ok")} App <strong>${app.slug ?? ""}</strong>
          ${app.appId !== undefined && html`(ID <code>${app.appId}</code>)`}.
        </p>
        ${
          app.installUrl &&
          html`<p>
            <a class="button" href="${safeHref(app.installUrl)}" rel="noreferrer"
              >Install on an account or organization</a
            >
          </p>`
        }
      </section>
      <section>
        <h2>Installations for this team</h2>
        ${table(
          ["Account", "Installation ID"],
          installations.map(
            (i) =>
              html`<tr>
                <td>${i.account}</td>
                <td><code>${i.installationId}</code></td>
              </tr>`,
          ),
          "Not installed anywhere yet. Install the App to link repositories.",
        )}
      </section>
      <section>
        <h2>Webhook secret</h2>
        <p>Rotate it if you think it leaked. clify updates the App on GitHub at the same time.</p>
        ${confirmAction(
          "Rotate secret…",
          "Generate a new webhook secret? Deliveries signed with the old one are rejected from now on.",
          "/github/rotate-secret",
          "Rotate webhook secret",
        )}
      </section>
      <section>
        <h2>Private key</h2>
        <p>
          Generate a new private key in the App's settings on GitHub, paste it here, then delete the
          old key on GitHub.
        </p>
        <form method="post" action="/github/private-key">
          ${formError(errors)}
          ${textarea({
            label: "Private key (PEM)",
            name: "privateKeyPem",
            errors,
            placeholder: "-----BEGIN RSA PRIVATE KEY-----",
          })}
          <div class="actions"><button type="submit">Replace private key</button></div>
        </form>
      </section>`,
    { status },
  );
};

export const rotateSecret = async (page: Page): Promise<Response> => {
  await page.directory.rotateGithubWebhookSecret();
  return redirect("/github?flash=github-secret-rotated");
};

export const savePrivateKey = async (page: Page): Promise<Response> => {
  const input = await readForm(page.request);
  const decoded = decodeKey(input);
  // Never echo the key back into the page.
  if (!decoded.ok) return githubView(page, { form: "key", errors: decoded.errors }, 422);
  try {
    await page.directory.setGithubPrivateKey(decoded.value.privateKeyPem);
  } catch (err) {
    return githubView(page, { form: "key", errors: { _form: errorMessage(err) } }, 400);
  }
  return redirect("/github?flash=github-key-saved");
};
