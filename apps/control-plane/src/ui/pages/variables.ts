import { Schema } from "effect";
import type { Link, VariableInfo, VariableScope } from "../../contracts.ts";
import { errorMessage, errorsFor, type FormState, type Page, render, value } from "../context.ts";
import {
  decodeWith,
  type FieldErrors,
  type FormInput,
  matching,
  oneOf,
  readForm,
} from "../forms.ts";
import { html, type Child } from "../html.ts";
import { badge, confirmAction, field, formError, redirect, select } from "../layout.ts";

const optionalText = (pattern: RegExp, message: string) =>
  Schema.optionalKey(Schema.Trim.check(Schema.isPattern(pattern, { message })));

const Target = {
  scope: oneOf(["team", "environment", "resource"], "Choose where the variable applies."),
  linkId: optionalText(/^\S{0,100}$/, "Choose a repository."),
  environment: optionalText(
    /^([A-Za-z0-9._\/-]{1,100})?$/,
    "Use letters, digits, '.', '_', '-' or '/' for the environment.",
  ),
  resourceKey: optionalText(
    /^([A-Za-z0-9._-]{1,100})?$/,
    "Use the resource key from coolify.json (letters, digits, '.', '_' or '-').",
  ),
  key: matching(
    /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
    "Start with a letter or '_', then use letters, digits or '_', for example DATABASE_URL.",
  ),
};

const SetVariable = Schema.Struct({
  ...Target,
  // Not trimmed: whitespace can be part of a secret.
  value: Schema.String.check(
    Schema.isMinLength(1, { message: "Enter a value. To remove the variable, delete it instead." }),
    Schema.isMaxLength(32768, { message: "Values can be at most 32 KB." }),
  ).annotateKey({ messageMissingKey: "Enter a value." }),
});
const DeleteVariable = Schema.Struct(Target);
const decodeSet = decodeWith(SetVariable);
const decodeDelete = decodeWith(DeleteVariable);

interface TargetInput {
  readonly scope: VariableScope;
  readonly linkId?: string;
  readonly environment?: string;
  readonly resourceKey?: string;
  readonly key: string;
}

/** Each scope needs a different set of fields; returns the cleaned target or field errors. */
const resolveTarget = (
  t: TargetInput,
): { ok: true; target: TargetInput } | { ok: false; errors: FieldErrors } => {
  const { scope, key, linkId = "", environment = "", resourceKey = "" } = t;
  if (scope === "team") return { ok: true, target: { scope, key } };
  const errors: Record<string, string> = {};
  if (!linkId) errors.linkId = "Choose the repository this variable belongs to.";
  if (!environment) errors.environment = "Enter the environment, for example production.";
  if (scope === "resource" && !resourceKey)
    errors.resourceKey = "Enter the resource key from coolify.json.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    target:
      scope === "environment"
        ? { scope, linkId, environment, key }
        : { scope, linkId, environment, resourceKey, key },
  };
};

const targetHidden = (v: VariableInfo): Record<string, string> => {
  const out: Record<string, string> = { scope: v.scope, key: v.key };
  if (v.linkId !== undefined) out.linkId = v.linkId;
  if (v.environment !== undefined) out.environment = v.environment;
  if (v.resourceKey !== undefined) out.resourceKey = v.resourceKey;
  return out;
};

const groupKey = (v: VariableInfo) =>
  v.scope === "team"
    ? "team"
    : v.scope === "environment"
      ? `environment\u0000${v.linkId}\u0000${v.environment}`
      : `resource\u0000${v.linkId}\u0000${v.environment}\u0000${v.resourceKey}`;

const groupTitle = (v: VariableInfo, repo: (id: string | undefined) => string): Child => {
  if (v.scope === "team") return "Team (all repositories)";
  if (v.scope === "environment") return html`Environment ${v.environment} · ${repo(v.linkId)}`;
  return html`Resource ${v.resourceKey} · ${v.environment} · ${repo(v.linkId)}`;
};

const row = (v: VariableInfo, i: number): Child => {
  const missing = v.required && !v.isSet;
  const hidden = targetHidden(v);
  const inputId = `replace-${i}`;
  return html`<tr class="${missing ? "missing" : ""}">
    <td><code>${v.key}</code></td>
    <td>
      ${v.isSet ? badge("set", "ok") : missing ? badge("missing", "bad") : badge("not set")}
      ${v.required && html`<span class="muted">required</span>`}
    </td>
    <td>
      <form method="post" action="/variables" class="secret">
        ${Object.entries(hidden).map(([k, val]) => html`<input type="hidden" name="${k}" value="${val}" />`)}
        <label class="sr" for="${inputId}">${v.isSet ? "New value" : "Value"} for ${v.key}</label>
        <input id="${inputId}" type="password" name="value" required autocomplete="off" />
        <button type="submit" class="secondary">${v.isSet ? "Replace" : "Set"}</button>
      </form>
    </td>
    <td>
      ${
        v.isSet &&
        confirmAction(
          "Delete…",
          html`Delete <code>${v.key}</code>? Resources that use it get no value on their next
            deploy.`,
          "/variables/delete",
          "Delete variable",
          hidden,
        )
      }
    </td>
  </tr>`;
};

export const variablesView = async (
  page: Page,
  state: FormState = {},
  status = 200,
): Promise<Response> => {
  const [variables, links] = await Promise.all([page.team.listVariables(), page.team.listLinks()]);
  const repoName = new Map<string, Link>(links.map((l) => [l.id, l]));
  const repo = (id: string | undefined) =>
    (id !== undefined && repoName.get(id)?.repository) || "unknown repository";

  const groups = new Map<string, VariableInfo[]>();
  for (const v of variables) {
    const k = groupKey(v);
    const list = groups.get(k);
    if (list) list.push(v);
    else groups.set(k, [v]);
  }
  const missing = variables.filter((v) => v.required && !v.isSet).length;
  let n = 0;
  const sections = [...groups.values()].map(
    (list) =>
      html`<section>
        <h2>${groupTitle(list[0]!, repo)}</h2>
        <div class="table">
          <table>
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">State</th>
                <th scope="col">Value</th>
                <th scope="col"></th>
              </tr>
            </thead>
            <tbody>
              ${list.map((v) => row(v, n++))}
            </tbody>
          </table>
        </div>
      </section>`,
  );

  const errors = errorsFor(state, "set");
  const v = (name: string) => value(state, "set", name);
  return render(
    page,
    "Variables",
    html`<p class="muted">
        Values are write-only: once saved they are encrypted and never shown again.
      </p>
      ${
        missing > 0 &&
        html`<p class="flash warn" role="status">
          ${missing === 1 ? "1 required variable has" : `${missing} required variables have`} no
          value. Resources that need them won't deploy until they are set.
        </p>`
      }
      ${sections.length === 0 ? html`<section><p class="muted">No variables yet.</p></section>` : sections}
      <section>
        <h2>Set variable</h2>
        <form method="post" action="/variables">
          ${formError(errors)}
          ${select({
            label: "Scope",
            name: "scope",
            value: v("scope") ?? "team",
            errors,
            options: [
              { value: "team", label: "Team: every repository and environment" },
              { value: "environment", label: "Environment: one environment of a repository" },
              { value: "resource", label: "Resource: one resource in an environment" },
            ],
          })}
          ${select({
            label: "Repository",
            name: "linkId",
            value: v("linkId"),
            errors,
            required: false,
            hint: "Needed for environment and resource scope.",
            options: [
              { value: "", label: "None" },
              ...links.map((l) => ({ value: l.id, label: l.repository })),
            ],
          })}
          ${field({
            label: "Environment",
            name: "environment",
            value: v("environment"),
            errors,
            required: false,
            placeholder: "production",
          })}
          ${field({
            label: "Resource key",
            name: "resourceKey",
            value: v("resourceKey"),
            errors,
            required: false,
            hint: "Needed for resource scope.",
          })}
          ${field({ label: "Key", name: "key", value: v("key"), errors, placeholder: "DATABASE_URL" })}
          ${field({ label: "Value", name: "value", type: "password", errors })}
          <div class="actions"><button type="submit">Save variable</button></div>
        </form>
      </section>`,
    { status },
  );
};

const failed = (page: Page, input: FormInput, errors: FieldErrors, status: number) =>
  variablesView(page, { form: "set", errors, values: input }, status);

export const setVariable = async (page: Page): Promise<Response> => {
  const input = await readForm(page.request);
  const decoded = decodeSet(input);
  if (!decoded.ok) return failed(page, input, decoded.errors, 422);
  const resolved = resolveTarget(decoded.value);
  if (!resolved.ok) return failed(page, input, resolved.errors, 422);
  try {
    await page.team.setVariable({ ...resolved.target, value: decoded.value.value });
  } catch (err) {
    return failed(page, input, { _form: errorMessage(err) }, 400);
  }
  return redirect("/variables?flash=variable-set");
};

export const deleteVariable = async (page: Page): Promise<Response> => {
  const input = await readForm(page.request);
  const decoded = decodeDelete(input);
  if (!decoded.ok) return failed(page, input, decoded.errors, 422);
  const resolved = resolveTarget(decoded.value);
  if (!resolved.ok) return failed(page, input, resolved.errors, 422);
  await page.team.setVariable({ ...resolved.target, value: null });
  return redirect("/variables?flash=variable-deleted");
};
