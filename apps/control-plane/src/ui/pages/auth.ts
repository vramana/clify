import type { Env } from "../../env.ts";
import { html, type Child } from "../html.ts";
import { htmlResponse } from "../layout.ts";

const signedOut = (nonce: string, title: string, body: Child, status = 200): Response =>
  htmlResponse(
    { title, nonce },
    html`<h1>${title}</h1>
      ${body}`,
    status,
    "narrow",
  );

const statusLine = html`<p class="flash" data-status role="alert" hidden></p>`;

/** Only same-site paths, so a crafted ?next= can't send people elsewhere after signing in. */
export const safeNext = (next: string | null): string =>
  next !== null && /^\/(?![/\\])[^\s]*$/.test(next) ? next : "/";

export const loginPage = (nonce: string, next: string): Response =>
  signedOut(
    nonce,
    "Sign in",
    html`<section data-auth>
        ${statusLine}
        <p>Use the passkey you created when you joined.</p>
        <button type="button" data-login data-next="${next}">Sign in with passkey</button>
      </section>
      <section data-auth>
        <h2>Use a recovery code</h2>
        <form data-recover data-next="${next}">
          ${statusLine}
          <label for="f-code">Recovery code</label>
          <input id="f-code" name="code" required autocomplete="one-time-code" spellcheck="false" />
          <p class="hint">
            Each code works once. After signing in, add a new passkey under Settings.
          </p>
          <div class="actions"><button type="submit">Sign in with recovery code</button></div>
        </form>
      </section>
      <p class="muted">Setting up a new install? <a href="/setup">Create the first owner</a>.</p>`,
  );

const registerBlock = (fields: Child, button: string): Child =>
  html`<section data-auth>
    <form data-register>
      ${statusLine}
      <label for="f-name">Your name</label>
      <input id="f-name" name="name" required maxlength="100" autocomplete="name" />
      ${fields}
      <div class="actions"><button type="submit">${button}</button></div>
    </form>
    <div data-codes-panel hidden>
      <h2 tabindex="-1">Save your recovery codes</h2>
      <p>
        Each code signs you in once if you lose your passkey. They are shown only now: store them in
        a password manager or print them.
      </p>
      <ol class="codes" id="recovery-codes" data-codes></ol>
      <div class="actions">
        <button type="button" class="secondary" data-copy="recovery-codes">Copy codes</button>
        <a class="button" href="/">I saved them, continue</a>
      </div>
    </div>
  </section>`;

export const setupPage = (nonce: string, env: Env): Response =>
  env.SETUP_TOKEN
    ? signedOut(
        nonce,
        "Set up clify",
        html`<p>
            Create the first owner account. You need the <code>SETUP_TOKEN</code> secret you set on
            the Worker. Unset it once you are in.
          </p>
          ${registerBlock(
            html`<label for="f-setup">Setup token</label>
              <input id="f-setup" name="setupToken" type="password" required autocomplete="off" />`,
            "Create owner with passkey",
          )}`,
      )
    : signedOut(
        nonce,
        "Setup is closed",
        html`<p>
          This install already has an owner, or the <code>SETUP_TOKEN</code> secret is not set. Ask
          an owner for an invite link, or <a href="/login">sign in</a>.
        </p>`,
        404,
      );

export const invitePage = (nonce: string, token: string): Response =>
  signedOut(
    nonce,
    "Join team",
    html`<p>
        You were invited to a team on this clify install. Enter your name and create a passkey to
        join.
      </p>
      ${registerBlock(
        html`<input type="hidden" name="inviteToken" value="${token}" />`,
        "Join with passkey",
      )}
      <p class="hint">If the invite has expired or was used, ask an owner for a new link.</p>`,
  );

export const signedOutNotFound = (nonce: string): Response =>
  signedOut(
    nonce,
    "Not found",
    html`<p>There is no page here. <a href="/login">Sign in</a></p>`,
    404,
  );
