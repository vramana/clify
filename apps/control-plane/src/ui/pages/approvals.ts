import { Schema } from "effect";
import type { ChangeSummary, RevisionSummary } from "../../contracts.ts";
import { errorMessage, type Page, render } from "../context.ts";
import { checkbox, decodeWith, readForm } from "../forms.ts";
import { html, type Child } from "../html.ts";
import { badge, redirect, shortSha, table, time } from "../layout.ts";

const Approve = Schema.Struct({ deleteData: checkbox });
const decodeApprove = decodeWith(Approve);

const ACTION_TONE = {
  create: "ok",
  update: "",
  rename: "",
  replace: "warn",
  remove: "bad",
} as const;

const changeRow = (c: ChangeSummary): Child =>
  html`<tr>
    <td>${badge(c.action, ACTION_TONE[c.action])}</td>
    <td>
      ${c.from !== undefined ? html`<code>${c.from}</code> → ` : ""}<code>${c.resourceKey}</code>
    </td>
    <td>${c.destructive ? badge("destructive", "bad") : html`<span class="muted">no</span>`}</td>
    <td>
      ${
        c.fields.length === 0
          ? html`<span class="muted">–</span>`
          : c.fields.map((f) => html`<code>${f}</code> `)
      }
    </td>
  </tr>`;

const reauthBlock = (): Child =>
  html`<div data-auth class="card">
    <p>
      Approving a plan can delete or replace running resources, so confirm it's you first. This
      lasts 5 minutes.
    </p>
    <p class="flash error" data-status role="alert" hidden></p>
    <button type="button" data-reauth>Confirm with passkey</button>
  </div>`;

const revisionCard = (
  r: RevisionSummary,
  repository: string,
  verified: boolean,
  error: string | undefined,
): Child => {
  const id = encodeURIComponent(r.id);
  const removes = r.changes.some((c) => c.action === "remove");
  return html`<section aria-labelledby="rev-${r.id}">
    <h2 id="rev-${r.id}">
      ${repository} · ${r.environment} · <code>${shortSha(r.commitSha)}</code>
    </h2>
    <p class="muted">Planned ${time(r.createdAt)}.</p>
    ${error && html`<p class="flash error" role="alert">${error}</p>`}
    ${table(["Action", "Resource", "Destructive", "Fields"], r.changes.map(changeRow), "No changes.")}
    <div class="actions">
      ${
        verified
          ? html`<form method="post" action="/approvals/${id}/approve">
              ${
                removes &&
                html`<label class="check"
                  ><input type="checkbox" name="deleteData" /> Also delete data of removed resources
                  (volumes and databases). This can't be undone.</label
                >`
              }
              <div class="actions"><button type="submit">Approve plan</button></div>
            </form>`
          : html`<span class="muted">Confirm with your passkey above to approve.</span>`
      }
      <form class="inline" method="post" action="/approvals/${id}/reject">
        <button type="submit" class="secondary">Reject plan</button>
      </form>
    </div>
  </section>`;
};

export const approvalsView = async (
  page: Page,
  failure?: { readonly revisionId: string; readonly message: string },
  status = 200,
): Promise<Response> => {
  const [revisions, links] = await Promise.all([
    page.team.listRevisions(50),
    page.team.listLinks(),
  ]);
  const repoName = new Map(links.map((l) => [l.id, l.repository]));
  const pending = revisions.filter((r) => r.status === "awaiting_approval");
  return render(
    page,
    "Approvals",
    pending.length === 0
      ? html`<section><p>No plans are waiting for approval.</p></section>`
      : html`<p>
            Removals and replacements wait here. Approving applies every change in the plan;
            rejecting changes nothing. To undo a change later, revert the commit.
          </p>
          ${!page.recentlyVerified && reauthBlock()}
          ${pending.map((r) =>
            revisionCard(
              r,
              repoName.get(r.linkId) ?? "unknown repository",
              page.recentlyVerified,
              failure?.revisionId === r.id ? failure.message : undefined,
            ),
          )}`,
    { status },
  );
};

export const approve = async (page: Page, revisionId: string): Promise<Response> => {
  const input = await readForm(page.request);
  if (!page.recentlyVerified) {
    return render(
      page,
      "Confirm it's you",
      html`<p>Approving plans needs a passkey check from the last 5 minutes.</p>
        ${reauthBlock()}
        <p><a href="/approvals">Back to approvals</a></p>`,
      { status: 403 },
    );
  }
  const decoded = decodeApprove(input);
  if (!decoded.ok)
    return approvalsView(page, { revisionId, message: "The form was invalid. Try again." }, 422);
  try {
    await page.team.approve(revisionId, page.user.userId, decoded.value.deleteData === "on");
  } catch (err) {
    return approvalsView(page, { revisionId, message: errorMessage(err) }, 400);
  }
  return redirect("/approvals?flash=plan-approved");
};

export const reject = async (page: Page, revisionId: string): Promise<Response> => {
  try {
    await page.team.reject(revisionId, page.user.userId);
  } catch (err) {
    return approvalsView(page, { revisionId, message: errorMessage(err) }, 400);
  }
  return redirect("/approvals?flash=plan-rejected");
};
