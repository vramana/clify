import { Schema } from "effect";
import { errorMessage, errorsFor, type FormState, type Page, render } from "../context.ts";
import { decodeWith, oneOf, readForm } from "../forms.ts";
import { html } from "../html.ts";
import {
  badge,
  confirmAction,
  dateTime,
  formError,
  redirect,
  secretBlock,
  select,
  table,
  time,
} from "../layout.ts";

const Invite = Schema.Struct({ role: oneOf(["owner", "member"], "Choose a role.") });
const decodeInvite = decodeWith(Invite);

interface CreatedInvite {
  readonly url: string;
  readonly expiresAt: number;
  readonly role: string;
}

export const membersView = async (
  page: Page,
  state: FormState & { readonly invite?: CreatedInvite } = {},
  status = 200,
): Promise<Response> => {
  const members = await page.directory.listMembers(page.user.teamId);
  const errors = errorsFor(state, "invite");
  const rows = members.map(
    (m) =>
      html`<tr>
        <td>
          <strong>${m.name}</strong
          >${m.userId === page.user.userId && html` <span class="muted">(you)</span>`}
        </td>
        <td>${m.role === "owner" ? badge("owner", "ok") : badge("member")}</td>
        <td>${time(m.createdAt)}</td>
        <td>
          ${
            m.userId !== page.user.userId &&
            confirmAction(
              "Remove…",
              html`Remove <strong>${m.name}</strong> from the team? They are signed out of it at
                once.`,
              `/members/${encodeURIComponent(m.userId)}/remove`,
              "Remove member",
            )
          }
        </td>
      </tr>`,
  );
  return render(
    page,
    "Members",
    html`${
        state.invite &&
        html`<section>
          <h2>Invite link (${state.invite.role})</h2>
          <p>
            Send this link to the person you are inviting. It works once and expires
            ${time(state.invite.expiresAt)} (${dateTime(state.invite.expiresAt)}).
          </p>
          ${secretBlock("invite-url", state.invite.url)}
          <p class="hint">This link is shown only once.</p>
        </section>`
      }
      <section>${table(["Name", "Role", "Joined", ""], rows, "No members.")}</section>
      <section>
        <h2>Invite member</h2>
        <p>
          Owners can do everything. Members can view everything, set variables and approve plans.
        </p>
        <form method="post" action="/members/invite">
          ${formError(errors)}
          ${select({
            label: "Role",
            name: "role",
            value: "member",
            errors,
            options: [
              { value: "member", label: "Member" },
              { value: "owner", label: "Owner" },
            ],
          })}
          <div class="actions"><button type="submit">Create invite link</button></div>
        </form>
      </section>`,
    { status },
  );
};

export const createInvite = async (page: Page): Promise<Response> => {
  const input = await readForm(page.request);
  const decoded = decodeInvite(input);
  if (!decoded.ok) return membersView(page, { form: "invite", errors: decoded.errors }, 422);
  try {
    const invite = await page.directory.createInvite(page.user.teamId, decoded.value.role);
    return membersView(page, { invite: { ...invite, role: decoded.value.role } });
  } catch (err) {
    return membersView(page, { form: "invite", errors: { _form: errorMessage(err) } }, 400);
  }
};

export const removeMember = async (page: Page, userId: string): Promise<Response> => {
  if (userId === page.user.userId) {
    return membersView(
      page,
      {
        form: "invite",
        errors: { _form: "You can't remove yourself. Ask another owner to do it." },
      },
      400,
    );
  }
  await page.directory.removeMember(page.user.teamId, userId);
  return redirect("/members?flash=member-removed");
};
