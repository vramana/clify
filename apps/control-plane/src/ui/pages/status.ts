import type { Metrics } from "@clify/protocol";
import type { ResourceStatus, RevisionSummary, ServerSummary } from "../../contracts.ts";
import { errorMessage, type Page, render } from "../context.ts";
import { html, type Html } from "../html.ts";
import { badge, shortSha, table, time } from "../layout.ts";

const gb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);

export const usage = (m: Metrics | undefined): { memory: string; disk: string } => {
  if (!m) return { memory: "–", disk: "–" };
  const memUsed = m.memTotalMb - m.memAvailableMb;
  const diskUsed = m.diskTotalMb - m.diskFreeMb;
  const pct = (used: number, total: number) => (total > 0 ? Math.round((used / total) * 100) : 0);
  return {
    memory: `${gb(memUsed)} / ${gb(m.memTotalMb)} (${pct(memUsed, m.memTotalMb)}%)`,
    disk: `${gb(diskUsed)} / ${gb(m.diskTotalMb)} (${pct(diskUsed, m.diskTotalMb)}%)`,
  };
};

export const onlineBadge = (s: ServerSummary): Html =>
  s.online ? badge("online", "ok") : badge("offline", "bad");

const HEALTH_TONE = { running: "ok", degraded: "warn", stopped: "", failed: "bad" } as const;

const healthBadge = (h: ResourceStatus["health"]) =>
  h === undefined ? html`<span class="muted">unknown</span>` : badge(h, HEALTH_TONE[h]);

export const revisionStatus = (r: RevisionSummary): Html => {
  switch (r.status) {
    case "applied":
      return badge("applied", "ok");
    case "failed":
      return badge("failed", "bad");
    case "awaiting_approval":
      return badge("awaiting approval", "warn");
    case "rejected":
    case "superseded":
      return badge(r.status);
    default:
      return badge(r.status, "warn");
  }
};

const deployLink = (r: ResourceStatus) => {
  const d = r.lastDeploy;
  if (!d) return html`<span class="muted">never</span>`;
  const href = `/deploys/${encodeURIComponent(r.serverId)}/${encodeURIComponent(d.commandId)}`;
  return html`${d.ok ? badge("ok", "ok") : badge("failed", "bad")}
    <a href="${href}">${time(d.finishedAt)}</a> <code>${shortSha(d.commitSha)}</code>`;
};

const backupCell = (r: ResourceStatus) => {
  const b = r.lastBackup;
  if (!b)
    return r.type === "postgresql" || r.type === "redis"
      ? html`<span class="muted">none</span>`
      : "–";
  return html`${b.ok ? badge("ok", "ok") : badge("failed", "bad")} ${time(b.at)}`;
};

export const statusPage = async (page: Page): Promise<Response> => {
  const status = await page.team.status();
  const serverName = new Map(status.servers.map((s) => [s.id, s.name]));

  const servers = status.servers.map((s) => {
    const u = usage(s.metrics);
    return html`<tr>
      <td>${s.name}</td>
      <td>${onlineBadge(s)}</td>
      <td>${time(s.lastSeenAt)}</td>
      <td>${u.memory}</td>
      <td>${u.disk}</td>
    </tr>`;
  });

  const resources = status.resources.map(
    (r) =>
      html`<tr class="${r.missingVariables.length > 0 ? "missing" : ""}">
        <td><strong>${r.resourceKey}</strong></td>
        <td>${r.environment}</td>
        <td>${r.type}</td>
        <td>${serverName.get(r.serverId) ?? r.serverId}</td>
        <td>
          ${
            r.domains.length === 0
              ? html`<span class="muted">none</span>`
              : r.domains.map((d) => html`<a href="https://${d}" rel="noreferrer">${d}</a><br />`)
          }
        </td>
        <td>${healthBadge(r.health)}</td>
        <td>${deployLink(r)}</td>
        <td>
          ${
            r.missingVariables.length === 0
              ? html`<span class="muted">none</span>`
              : html`<a href="/variables"
                  >${r.missingVariables.map((k) => html`<code>${k}</code> `)}</a
                >`
          }
        </td>
        <td>${backupCell(r)}</td>
      </tr>`,
  );

  const revisions = status.recentRevisions.map(
    (r) =>
      html`<tr>
        <td>${time(r.createdAt)}</td>
        <td>${r.environment}</td>
        <td><code>${shortSha(r.commitSha)}</code></td>
        <td>${revisionStatus(r)}${r.error && html`<p class="err">${r.error}</p>`}</td>
        <td>${r.changes.length}</td>
      </tr>`,
  );

  const pending = status.pendingApprovals;
  return render(
    page,
    "Status",
    html`${
        pending > 0 &&
        html`<p class="flash warn" role="status">
          ${pending === 1 ? "1 plan is" : `${pending} plans are`} waiting for approval.
          <a href="/approvals">Review plans</a>
        </p>`
      }
      <section>
        <h2>Servers</h2>
        ${table(
          ["Server", "State", "Last seen", "Memory", "Disk"],
          servers,
          "No servers yet. Add one on the Servers page.",
        )}
      </section>
      <section>
        <h2>Resources</h2>
        ${table(
          [
            "Resource",
            "Environment",
            "Type",
            "Server",
            "Domains",
            "Health",
            "Last deploy",
            "Missing variables",
            "Last backup",
          ],
          resources,
          "No resources yet. Link a repository with a coolify.json to deploy one.",
        )}
      </section>
      <section>
        <h2>Recent revisions</h2>
        ${table(
          ["Planned", "Environment", "Commit", "Status", "Changes"],
          revisions,
          "No revisions yet.",
        )}
        <p><a href="/approvals">Pending approvals: ${pending}</a></p>
      </section>`,
  );
};

export const deployLogPage = async (
  page: Page,
  serverId: string,
  commandId: string,
): Promise<Response | null> => {
  const servers = await page.team.listServers();
  const server = servers.find((s) => s.id === serverId);
  if (!server) return null;
  let lines: ReadonlyArray<string> = [];
  let failure: string | undefined;
  try {
    lines = await page.team.commandLog(serverId, commandId);
  } catch (err) {
    failure = errorMessage(err);
  }
  return render(
    page,
    "Deploy log",
    html`<p>
        Server <strong>${server.name}</strong>, command <code>${commandId}</code>.
        <a href="/">Back to status</a>
      </p>
      ${
        failure &&
        html`<p class="flash error" role="alert">
          The log couldn't be fetched from ${server.name}: ${failure} If the server is offline, try
          again when it reconnects.
        </p>`
      }
      ${
        failure !== undefined
          ? ""
          : lines.length === 0
            ? html`<p class="muted">This command produced no output.</p>`
            : html`<pre class="log" tabindex="0" aria-label="Command output">
${lines.join("\n")}</pre>`
      }`,
  );
};
