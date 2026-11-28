import { Schema } from "effect";
import type { Scope } from "../../contracts.ts";
import { errorMessage, errorsFor, type FormState, type Page, render, value } from "../context.ts";
import { decodeWith, oneOf, readForm, text } from "../forms.ts";
import { html } from "../html.ts";
import {
  badge,
  confirmAction,
  field,
  formError,
  redirect,
  secretBlock,
  select,
  table,
  time,
} from "../layout.ts";

const SCOPES: ReadonlyArray<{ value: Scope; label: string }> = [
  { value: "read", label: "read: view status" },
  { value: "write", label: "write: change settings, links and variables" },
  { value: "deploy", label: "deploy: approve plans and redeploy" },
];

const CreateToken = Schema.Struct({
  name: text("Enter a name that says where the token is used, for example ci-deploy.", 100),
  scopes: Schema.Array(
    Schema.Literals(["read", "write", "deploy"]).annotate({
      message: "Choose read, write or deploy.",
    }),
  ).check(Schema.isMinLength(1, { message: "Choose at least one scope." })),
  expiresInDays: oneOf(["30", "90", "365", "never"], "Choose when the token expires."),
});
const decodeCreate = decodeWith(CreateToken);

interface CreatedToken {
  readonly name: string;
  readonly token: string;
}

export const tokensView = async (
  page: Page,
  state: FormState & { readonly created?: CreatedToken } = {},
  status = 200,
): Promise<Response> => {
  const tokens = await page.directory.listApiTokens(page.user.teamId);
  const errors = errorsFor(state, "create");
  const chosen = state.form === "create" ? state.values?.scopes : undefined;
  const checked = (s: Scope) =>
    (Array.isArray(chosen) ? chosen.includes(s) : s === "read") && html`checked`;

  const rows = tokens.map(
    (t) =>
      html`<tr>
        <td><strong>${t.name}</strong></td>
        <td>${t.scopes.map((s) => html`${badge(s)} `)}</td>
        <td>${time(t.createdAt)}</td>
        <td>${time(t.lastUsedAt)}</td>
        <td>
          ${
            t.expiresAt === undefined
              ? html`<span class="muted">never</span>`
              : t.expiresAt < Date.now()
                ? badge("expired", "bad")
                : time(t.expiresAt)
          }
        </td>
        <td>
          ${confirmAction(
            "Revoke…",
            html`Revoke <strong>${t.name}</strong>? Anything using it gets 401 from now on.`,
            `/tokens/${encodeURIComponent(t.id)}/revoke`,
            "Revoke token",
          )}
        </td>
      </tr>`,
  );

  return render(
    page,
    "API tokens",
    html`${
        state.created &&
        html`<section>
          <h2>Token ${state.created.name}</h2>
          <p>Copy it now. It is shown only once and can't be recovered.</p>
          ${secretBlock("new-token", state.created.token)}
        </section>`
      }
      <section>
        ${table(
          ["Name", "Scopes", "Created", "Last used", "Expires", ""],
          rows,
          "No API tokens yet.",
        )}
      </section>
      <section>
        <h2>Create token</h2>
        <form method="post" action="/tokens">
          ${formError(errors)}
          ${field({ label: "Name", name: "name", value: value(state, "create", "name"), errors })}
          <fieldset ${errors?.scopes && html`aria-describedby="scopes-err"`}>
            <legend>Scopes</legend>
            ${SCOPES.map(
              (s) =>
                html`<label class="check"
                  ><input type="checkbox" name="scopes" value="${s.value}" ${checked(s.value)} />
                  ${s.label}</label
                >`,
            )}
            ${errors?.scopes && html`<p class="err" id="scopes-err">${errors.scopes}</p>`}
          </fieldset>
          ${select({
            label: "Expires",
            name: "expiresInDays",
            value: value(state, "create", "expiresInDays") ?? "90",
            errors,
            options: [
              { value: "30", label: "In 30 days" },
              { value: "90", label: "In 90 days" },
              { value: "365", label: "In 1 year" },
              { value: "never", label: "Never" },
            ],
          })}
          <div class="actions"><button type="submit">Create token</button></div>
        </form>
      </section>`,
    { status },
  );
};

export const createToken = async (page: Page): Promise<Response> => {
  const input = await readForm(page.request, ["scopes"]);
  const decoded = decodeCreate(input);
  if (!decoded.ok)
    return tokensView(page, { form: "create", errors: decoded.errors, values: input }, 422);
  const { name, scopes, expiresInDays } = decoded.value;
  try {
    const created = await page.directory.createApiToken({
      teamId: page.user.teamId,
      name,
      scopes: [...new Set(scopes)],
      expiresInDays: expiresInDays === "never" ? null : Number(expiresInDays),
    });
    return tokensView(page, { created: { name, token: created.token } });
  } catch (err) {
    return tokensView(
      page,
      { form: "create", errors: { _form: errorMessage(err) }, values: input },
      400,
    );
  }
};

export const revokeToken = async (page: Page, tokenId: string): Promise<Response> => {
  await page.directory.revokeApiToken(page.user.teamId, tokenId);
  return redirect("/tokens?flash=token-revoked");
};
