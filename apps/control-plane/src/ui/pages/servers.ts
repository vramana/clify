import { Schema } from "effect";
import { errorMessage, errorsFor, type FormState, type Page, render, value } from "../context.ts";
import { decodeWith, readForm, text } from "../forms.ts";
import { html, type Child } from "../html.ts";
import {
  confirmAction,
  dateTime,
  field,
  formError,
  postButton,
  redirect,
  secretBlock,
  table,
  time,
} from "../layout.ts";
import { onlineBadge, usage } from "./status.ts";

const AddServer = Schema.Struct({
  name: text("Enter a name for the server, for example web-1.", 63),
});
const decodeAddServer = decodeWith(AddServer);

interface Enrollment {
  readonly serverName: string;
  readonly installCommand: string;
  readonly expiresAt: number;
}

const enrollmentBlock = (e: Enrollment): Child =>
  html`<section aria-labelledby="install-h">
    <h2 id="install-h" tabindex="-1">Install the agent on ${e.serverName}</h2>
    <p>
      Run this command as root on the server. It installs Podman, cloudflared and the clify agent,
      then connects back. It works once and expires ${time(e.expiresAt)} (${dateTime(e.expiresAt)}).
    </p>
    ${secretBlock("install-command", e.installCommand)}
    <p class="hint">This command is shown only once. Re-enroll the server to get a new one.</p>
  </section>`;

export const serversView = async (
  page: Page,
  state: FormState & { readonly enrollment?: Enrollment } = {},
  status = 200,
): Promise<Response> => {
  const servers = await page.team.listServers();
  const owner = page.user.role === "owner";
  const rows = servers.map((s) => {
    const u = usage(s.metrics);
    const id = encodeURIComponent(s.id);
    return html`<tr>
      <td>
        <strong>${s.name}</strong
        >${s.hostname && html`<br /><span class="muted">${s.hostname}</span>`}
      </td>
      <td>${onlineBadge(s)}</td>
      <td>${time(s.lastSeenAt)}</td>
      <td>${s.agentVersion ?? html`<span class="muted">–</span>`}</td>
      <td>${u.memory}</td>
      <td>${u.disk}</td>
      ${
        owner &&
        html`<td>
          ${postButton(`/servers/${id}/reenroll`, "Re-enroll", { cls: "secondary" })}
          ${confirmAction(
            "Remove…",
            html`Remove <strong>${s.name}</strong>? Its agent is disconnected and its resources stop
              being managed. Containers already running on the machine are not deleted.`,
            `/servers/${id}/remove`,
            "Remove server",
          )}
        </td>`
      }
    </tr>`;
  });
  const errors = errorsFor(state, "add");
  return render(
    page,
    "Servers",
    html`${state.enrollment && enrollmentBlock(state.enrollment)}
      <section>
        ${table(
          [
            "Server",
            "State",
            "Last seen",
            "Agent",
            "Memory",
            "Disk",
            ...(owner ? ["Actions"] : []),
          ],
          rows,
          "No servers yet.",
        )}
      </section>
      ${
        owner &&
        html`<section>
          <h2>Add server</h2>
          <form method="post" action="/servers">
            ${formError(errors)}
            ${field({
              label: "Name",
              name: "name",
              value: value(state, "add", "name"),
              errors,
              hint: "Shown in this dashboard. The machine's hostname is reported by the agent.",
            })}
            <div class="actions"><button type="submit">Add server</button></div>
          </form>
        </section>`
      }`,
    { status },
  );
};

export const addServer = async (page: Page): Promise<Response> => {
  const input = await readForm(page.request);
  const decoded = decodeAddServer(input);
  if (!decoded.ok)
    return serversView(page, { form: "add", errors: decoded.errors, values: input }, 422);
  try {
    const r = await page.team.addServer(decoded.value.name);
    return serversView(page, {
      enrollment: {
        serverName: decoded.value.name,
        installCommand: r.installCommand,
        expiresAt: r.expiresAt,
      },
    });
  } catch (err) {
    return serversView(
      page,
      { form: "add", errors: { _form: errorMessage(err) }, values: input },
      502,
    );
  }
};

export const reenrollServer = async (page: Page, serverId: string): Promise<Response | null> => {
  const servers = await page.team.listServers();
  const server = servers.find((s) => s.id === serverId);
  if (!server) return null;
  const r = await page.team.reenrollServer(serverId);
  return serversView(page, {
    enrollment: {
      serverName: server.name,
      installCommand: r.installCommand,
      expiresAt: r.expiresAt,
    },
  });
};

export const removeServer = async (page: Page, serverId: string): Promise<Response> => {
  await page.team.removeServer(serverId);
  return redirect("/servers?flash=server-removed");
};
