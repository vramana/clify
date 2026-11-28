import { Schema } from "effect";
import { errorMessage, errorsFor, type FormState, type Page, render, value } from "../context.ts";
import { decodeWith, matching, readForm } from "../forms.ts";
import { html } from "../html.ts";
import {
  confirmAction,
  field,
  formError,
  postButton,
  redirect,
  select,
  table,
  time,
} from "../layout.ts";

const LinkRepo = Schema.Struct({
  installationId: matching(/^\d{1,12}$/, "Choose a GitHub installation."),
  repository: matching(
    /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/,
    'Enter the repository as "owner/name", for example acme/web.',
  ),
  path: matching(
    /^(?!\/)(?!.*\.\.)[A-Za-z0-9._\/-]{1,200}\.json$/,
    "Enter a relative path to a .json file, for example coolify.json or deploy/coolify.json.",
  ),
  defaultServerId: matching(
    /^\S{1,100}$/,
    "Choose the server that resources deploy to by default.",
  ),
});
const decodeLinkRepo = decodeWith(LinkRepo);

export const linksView = async (
  page: Page,
  state: FormState = {},
  status = 200,
): Promise<Response> => {
  const owner = page.user.role === "owner";
  const [links, servers, installations] = await Promise.all([
    page.team.listLinks(),
    page.team.listServers(),
    owner ? page.directory.listInstallations(page.user.teamId) : Promise.resolve([]),
  ]);
  const serverName = new Map(servers.map((s) => [s.id, s.name]));
  const rows = links.map((l) => {
    const id = encodeURIComponent(l.id);
    return html`<tr>
      <td>
        <a href="https://github.com/${l.repository}" rel="noreferrer"
          ><strong>${l.repository}</strong></a
        >
      </td>
      <td><code>${l.path}</code></td>
      <td>
        ${serverName.get(l.defaultServerId) ?? html`<span class="muted">removed server</span>`}
      </td>
      <td>${time(l.createdAt)}</td>
      ${
        owner &&
        html`<td>
          ${postButton(`/links/${id}/replan`, "Plan again", { cls: "secondary" })}
          ${confirmAction(
            "Unlink…",
            html`Unlink <strong>${l.repository}</strong>? Pushes stop deploying. Running resources
              are left as they are.`,
            `/links/${id}/unlink`,
            "Unlink repository",
          )}
        </td>`
      }
    </tr>`;
  });

  const errors = errorsFor(state, "link");
  const linkForm =
    installations.length === 0
      ? html`<p>
          Install the GitHub App on an account or organization first.
          <a href="/github">Go to GitHub settings</a>
        </p>`
      : servers.length === 0
        ? html`<p>Add a server first. <a href="/servers">Add server</a></p>`
        : html`<form method="post" action="/links">
            ${formError(errors)}
            ${select({
              label: "GitHub installation",
              name: "installationId",
              value: value(state, "link", "installationId"),
              errors,
              options: installations.map((i) => ({
                value: String(i.installationId),
                label: i.account,
              })),
            })}
            ${field({
              label: "Repository",
              name: "repository",
              placeholder: "owner/name",
              value: value(state, "link", "repository"),
              errors,
            })}
            ${field({
              label: "Config path",
              name: "path",
              value: value(state, "link", "path") ?? "coolify.json",
              errors,
              hint: "Path of the coolify.json file in the repository.",
            })}
            ${select({
              label: "Default server",
              name: "defaultServerId",
              value: value(state, "link", "defaultServerId"),
              errors,
              options: servers.map((s) => ({ value: s.id, label: s.name })),
            })}
            <div class="actions"><button type="submit">Link repository</button></div>
          </form>`;

  return render(
    page,
    "Repositories",
    html`<section>
        ${table(
          ["Repository", "Config", "Default server", "Linked", ...(owner ? ["Actions"] : [])],
          rows,
          "No repositories linked yet.",
        )}
      </section>
      ${
        owner &&
        html`<section>
          <h2>Link repository</h2>
          ${linkForm}
        </section>`
      }`,
    { status },
  );
};

export const linkRepo = async (page: Page): Promise<Response> => {
  const input = await readForm(page.request);
  const decoded = decodeLinkRepo(input);
  if (!decoded.ok)
    return linksView(page, { form: "link", errors: decoded.errors, values: input }, 422);
  const { installationId, repository, path, defaultServerId } = decoded.value;
  try {
    await page.team.linkRepo({
      installationId: Number(installationId),
      repository,
      path,
      defaultServerId,
    });
  } catch (err) {
    return linksView(
      page,
      { form: "link", errors: { _form: errorMessage(err) }, values: input },
      400,
    );
  }
  return redirect("/links?flash=link-added");
};

export const unlinkRepo = async (page: Page, linkId: string): Promise<Response> => {
  await page.team.unlinkRepo(linkId);
  return redirect("/links?flash=link-removed");
};

export const replan = async (page: Page, linkId: string): Promise<Response> => {
  await page.team.replan(linkId);
  return redirect("/links?flash=replan-started");
};
