import type { Role, TeamId } from "../contracts.ts";
import { type Child, html, Html, raw } from "./html.ts";
import { SCRIPT } from "./script.ts";
import type { FieldErrors } from "./forms.ts";

const CSS = `
:root{color-scheme:light dark;--bg:#f7f7f8;--fg:#1b1d21;--muted:#5d6370;--card:#fff;--line:#dcdfe4;
--accent:#2453d6;--accent-fg:#fff;--ok:#17703a;--ok-bg:#e6f4ea;--warn:#8a5a00;--warn-bg:#fff4d6;
--bad:#b3261e;--bad-bg:#fde8e6;--focus:#2453d6;--code:#eef0f3}
@media (prefers-color-scheme:dark){:root{--bg:#121417;--fg:#e7e9ec;--muted:#9aa1ad;--card:#1b1e23;
--line:#30353d;--accent:#7aa2ff;--accent-fg:#0b1020;--ok:#6fd394;--ok-bg:#12301f;--warn:#f0c060;
--warn-bg:#33280f;--bad:#ff8a80;--bad-bg:#3a1714;--focus:#9db9ff;--code:#0d0f12}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}
header{background:var(--card);border-bottom:1px solid var(--line)}
.bar{max-width:1100px;margin:0 auto;padding:.5rem 1rem;display:flex;flex-wrap:wrap;gap:.5rem 1rem;align-items:center}
.brand{font-weight:700;text-decoration:none;color:var(--fg)}
nav{display:flex;flex-wrap:wrap;gap:.25rem}
nav a{padding:.25rem .5rem;border-radius:6px;text-decoration:none;color:var(--muted)}
nav a[aria-current=page]{background:var(--code);color:var(--fg);font-weight:600}
.who{margin-left:auto;display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;color:var(--muted)}
main{max-width:1100px;margin:0 auto;padding:1rem}
main.narrow{max-width:460px;padding-top:3rem}
h1{font-size:1.5rem;margin:.5rem 0 1rem}h2{font-size:1.15rem;margin:1.5rem 0 .5rem}
section,.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:1rem;margin:0 0 1rem}
section>h2:first-child{margin-top:0}
.table{overflow-x:auto}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:.4rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:.8rem;text-transform:uppercase;letter-spacing:.03em;color:var(--muted)}
tr.missing td{background:var(--warn-bg)}
fieldset{border:1px solid var(--line);border-radius:6px;margin:.75rem 0;padding:.25rem .75rem .75rem}legend{font-weight:600;padding:0 .25rem}
label{display:block;font-weight:600;margin:.75rem 0 .25rem}
.check{display:flex;gap:.5rem;align-items:center;font-weight:400}
input,select,textarea{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:.45rem .6rem;width:100%;max-width:100%}
input[type=checkbox]{width:auto}
textarea{min-height:8rem;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.85rem}
[aria-invalid=true]{border-color:var(--bad)}
.err{color:var(--bad);font-size:.9rem;margin:.25rem 0 0}
.hint{color:var(--muted);font-size:.9rem;margin:.25rem 0 0}
button,.button{font:inherit;font-weight:600;cursor:pointer;border:1px solid var(--accent);background:var(--accent);color:var(--accent-fg);border-radius:6px;padding:.45rem .9rem;text-decoration:none;display:inline-block}
button.secondary,.button.secondary{background:transparent;color:var(--accent)}
button.danger{background:var(--bad);border-color:var(--bad);color:#fff}
button:disabled{opacity:.6;cursor:progress}
.actions{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin-top:1rem}
form.inline{display:inline}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.flash{border-radius:6px;padding:.6rem .8rem;margin:0 0 1rem;border:1px solid}
.flash.ok{background:var(--ok-bg);color:var(--ok)}.flash.error{background:var(--bad-bg);color:var(--bad)}
.flash.warn{background:var(--warn-bg);color:var(--warn)}
.badge{display:inline-block;font-size:.8rem;border-radius:999px;padding:0 .5rem;border:1px solid var(--line);white-space:nowrap}
.badge.ok{background:var(--ok-bg);color:var(--ok);border-color:transparent}
.badge.bad{background:var(--bad-bg);color:var(--bad);border-color:transparent}
.badge.warn{background:var(--warn-bg);color:var(--warn);border-color:transparent}
.muted{color:var(--muted)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
code,pre,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.85rem}
code{background:var(--code);padding:.05rem .3rem;border-radius:4px;overflow-wrap:anywhere}
pre{background:var(--code);border:1px solid var(--line);border-radius:6px;padding:.75rem;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
pre.log{max-height:70vh;white-space:pre}
.secret{display:flex;gap:.5rem;align-items:flex-start}.secret pre{flex:1;margin:0}
details.confirm{display:inline-block}
details.confirm>summary{cursor:pointer;color:var(--bad);list-style:none}
details.confirm>summary::-webkit-details-marker{display:none}
details.confirm[open]{display:block;border:1px solid var(--bad);border-radius:6px;padding:.5rem;margin:.5rem 0}
ol.codes{columns:2;font-family:ui-monospace,monospace}
@media (max-width:520px){.who{margin-left:0}th,td{padding:.35rem .3rem}main{padding:.75rem}}
`;

export interface Shell {
  readonly title: string;
  readonly nonce: string;
  readonly path?: string;
  /** Signed-in chrome. Omit for signed-out pages. */
  readonly user?: {
    readonly name: string;
    readonly role: Role;
    readonly teamId: TeamId;
    readonly teams: ReadonlyArray<{ readonly teamId: TeamId; readonly name: string }>;
  };
  readonly flash?: Flash | undefined;
}

export interface Flash {
  readonly tone: "ok" | "error" | "warn";
  readonly message: string;
}

const NAV: ReadonlyArray<{ href: string; label: string; ownerOnly?: boolean }> = [
  { href: "/", label: "Status" },
  { href: "/servers", label: "Servers" },
  { href: "/links", label: "Repositories" },
  { href: "/variables", label: "Variables" },
  { href: "/approvals", label: "Approvals" },
  { href: "/settings", label: "Settings" },
  { href: "/members", label: "Members", ownerOnly: true },
  { href: "/tokens", label: "API tokens", ownerOnly: true },
  { href: "/github", label: "GitHub", ownerOnly: true },
];

const current = (path: string | undefined, href: string) =>
  path === href || (href !== "/" && path?.startsWith(href + "/"));

const header = (shell: Shell): Html => {
  const user = shell.user;
  if (!user)
    return html`<header>
      <div class="bar"><span class="brand">clify</span></div>
    </header>`;
  const teamName = user.teams.find((t) => t.teamId === user.teamId)?.name ?? "";
  return html`<header>
    <div class="bar">
      <a class="brand" href="/">clify</a>
      <nav aria-label="Main">
        ${NAV.filter((n) => !n.ownerOnly || user.role === "owner").map(
          (n) =>
            html`<a
              href="${n.href}"
              ${current(shell.path, n.href) ? raw('aria-current="page"') : ""}
              >${n.label}</a
            >`,
        )}
      </nav>
      <div class="who">
        ${
          user.teams.length > 1
            ? html`<form class="inline" method="post" action="/team">
                <label class="check"
                  ><span class="muted">Team</span>
                  <select name="teamId" aria-label="Team">
                    ${user.teams.map(
                      (t) =>
                        html`<option
                          value="${t.teamId}"
                          ${t.teamId === user.teamId && raw("selected")}
                        >
                          ${t.name}
                        </option>`,
                    )}
                  </select>
                  <button class="secondary" type="submit">Switch</button></label
                >
              </form>`
            : html`<span>${teamName}</span>`
        }
        <span>${user.name} (${user.role})</span>
        <button class="secondary" type="button" data-logout>Sign out</button>
      </div>
    </div>
  </header>`;
};

export const flashBox = (flash: Flash | undefined): Child =>
  flash &&
  html`<p class="flash ${flash.tone}" role="${flash.tone === "ok" ? "status" : "alert"}">
    ${flash.message}
  </p>`;

export const document = (shell: Shell, body: Child, mainClass = ""): string =>
  html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="referrer" content="no-referrer" />
        <title>${shell.title} · clify</title>
        <style nonce="${shell.nonce}">
          ${raw(CSS)}
        </style>
      </head>
      <body>
        ${header(shell)}
        <main class="${mainClass}">${flashBox(shell.flash)}${body}</main>
        <script nonce="${shell.nonce}">
          ${raw(SCRIPT)};
        </script>
      </body>
    </html>`.value;

export const newNonce = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
};

const securityHeaders = (nonce: string): Record<string, string> => ({
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
});

export const htmlResponse = (shell: Shell, body: Child, status = 200, mainClass = ""): Response =>
  new Response(document(shell, body, mainClass), {
    status,
    headers: securityHeaders(shell.nonce),
  });

export const redirect = (location: string, headers: Record<string, string> = {}): Response =>
  new Response(null, { status: 303, headers: { Location: location, ...headers } });

// Components ---------------------------------------------------------------------------------

export interface FieldProps {
  readonly label: string;
  readonly name: string;
  readonly type?: string;
  readonly value?: string | undefined;
  readonly errors?: FieldErrors | undefined;
  readonly hint?: Child;
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly autocomplete?: string;
  readonly id?: string;
}

const describedBy = (id: string, hint: boolean, error: boolean) => {
  const ids = [hint && `${id}-hint`, error && `${id}-err`].filter(Boolean).join(" ");
  return ids ? html`aria-describedby="${ids}"` : "";
};

const fieldExtras = (id: string, hint: Child, error: string | undefined) =>
  html`${
    hint ? html`<p class="hint" id="${id}-hint">${hint}</p>` : ""
  }${error ? html`<p class="err" id="${id}-err">${error}</p>` : ""}`;

export const field = (p: FieldProps): Html => {
  const id = p.id ?? `f-${p.name}`;
  const error = p.errors?.[p.name];
  return html`<label for="${id}">${p.label}</label>
    <input
      id="${id}"
      name="${p.name}"
      type="${p.type ?? "text"}"
      value="${p.type === "password" ? "" : (p.value ?? "")}"
      ${p.required !== false && raw("required")}
      ${p.placeholder !== undefined && html`placeholder="${p.placeholder}"`}
      autocomplete="${p.autocomplete ?? "off"}"
      ${error && raw('aria-invalid="true"')}
      ${describedBy(id, Boolean(p.hint), Boolean(error))}
    />${fieldExtras(id, p.hint, error)}`;
};

export const textarea = (p: FieldProps): Html => {
  const id = p.id ?? `f-${p.name}`;
  const error = p.errors?.[p.name];
  return html`<label for="${id}">${p.label}</label>
    <textarea
      id="${id}"
      name="${p.name}"
      ${p.required !== false && raw("required")}
      ${p.placeholder !== undefined && html`placeholder="${p.placeholder}"`}
      spellcheck="false"
      ${error && raw('aria-invalid="true"')}
      ${describedBy(id, Boolean(p.hint), Boolean(error))}
    ></textarea
    >${fieldExtras(id, p.hint, error)}`;
};

export const select = (
  p: FieldProps & {
    readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  },
): Html => {
  const id = p.id ?? `f-${p.name}`;
  const error = p.errors?.[p.name];
  return html`<label for="${id}">${p.label}</label>
    <select
      id="${id}"
      name="${p.name}"
      ${p.required !== false && raw("required")}
      ${error && raw('aria-invalid="true"')}
      ${describedBy(id, Boolean(p.hint), Boolean(error))}
    >
      ${p.options.map(
        (o) =>
          html`<option value="${o.value}" ${o.value === p.value && raw("selected")}>
            ${o.label}
          </option>`,
      )}
    </select>
    ${fieldExtras(id, p.hint, error)}`;
};

export const formError = (errors: FieldErrors | undefined): Child =>
  errors?._form && html`<p class="flash error" role="alert">${errors._form}</p>`;

/** A one-button POST form. */
export const postButton = (
  action: string,
  label: string,
  opts: { readonly hidden?: Record<string, string>; readonly cls?: string } = {},
): Html =>
  html`<form class="inline" method="post" action="${action}">
    ${Object.entries(opts.hidden ?? {}).map(
      ([k, v]) => html`<input type="hidden" name="${k}" value="${v}" />`,
    )}
    <button type="submit" class="${opts.cls ?? ""}">${label}</button>
  </form>`;

/** Destructive action behind a disclosure, so it takes two deliberate clicks. */
export const confirmAction = (
  summary: string,
  warning: Child,
  action: string,
  button: string,
  hidden: Record<string, string> = {},
): Html =>
  html`<details class="confirm">
    <summary>${summary}</summary>
    <p>${warning}</p>
    ${postButton(action, button, { hidden, cls: "danger" })}
  </details>`;

/** Shows a secret once, with a copy button. */
export const secretBlock = (id: string, value: string, label = "Copy"): Html =>
  html`<div class="secret">
    <pre id="${id}">${value}</pre>
    <button type="button" class="secondary" data-copy="${id}">${label}</button>
  </div>`;

export const badge = (text: string, tone: "ok" | "bad" | "warn" | "" = ""): Html =>
  html`<span class="badge ${tone}">${text}</span>`;

const pad = (n: number) => String(n).padStart(2, "0");

export const dateTime = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
};

export const ago = (ms: number, now = Date.now()): string => {
  const s = Math.round((now - ms) / 1000);
  if (s < 0) {
    const f = -s;
    if (f < 3600) return `in ${Math.max(1, Math.round(f / 60))} min`;
    if (f < 172800) return `in ${Math.round(f / 3600)} h`;
    return `in ${Math.round(f / 86400)} days`;
  }
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};

export const time = (ms: number | undefined, empty = "never"): Html =>
  ms === undefined
    ? html`<span class="muted">${empty}</span>`
    : html`<time datetime="${new Date(ms).toISOString()}" title="${dateTime(ms)}"
        >${ago(ms)}</time
      >`;

export const shortSha = (sha: string): string => sha.slice(0, 7);

export const table = (headers: ReadonlyArray<string>, rows: Child, empty: string): Html =>
  html`<div class="table">
      <table>
        <thead>
          <tr>
            ${headers.map((h) => html`<th scope="col">${h}</th>`)}
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>
    ${Array.isArray(rows) && rows.length === 0 ? html`<p class="muted">${empty}</p>` : ""}`;
