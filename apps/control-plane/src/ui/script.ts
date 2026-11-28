/**
 * The only script on any page. Browser side of the /auth WebAuthn ceremonies (docs/auth-api.md),
 * sign out, and copy buttons. Elements opt in with data attributes:
 *   [data-login]        button: sign in with a passkey, then go to data-next
 *   form[data-recover]  sign in with a recovery code
 *   form[data-register] create the account (name + setupToken or inviteToken), show codes
 *   [data-reauth]       button: confirm with passkey, then reload
 *   [data-add-passkey]  button: register another passkey for the signed-in user
 *   [data-logout]       button: sign out
 *   [data-copy=id]      button: copy the text of #id
 * Errors go to the nearest [data-status] inside the same [data-auth] block.
 */
export const SCRIPT = `(() => {
  const toBuf = (s) => {
    s = s.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  };
  const toB64u = (buf) => {
    if (!buf) return null;
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  };
  const post = async (path, body) => {
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body || {}),
    });
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) throw new Error((data && data.error) || "The server answered " + res.status + ". Try again.");
    return data || {};
  };
  const supported = () => typeof window.PublicKeyCredential === "function" && !!navigator.credentials;
  const explain = (err) => {
    const name = err && err.name;
    if (name === "NotAllowedError") return "The passkey prompt was closed or timed out. Try again.";
    if (name === "InvalidStateError") return "A passkey for this account already exists on this device.";
    if (name === "SecurityError") return "Passkeys only work over HTTPS on the configured domain.";
    return (err && err.message) || "Something went wrong. Try again.";
  };
  const statusBox = (el) => {
    const scope = el.closest("[data-auth]") || document;
    return scope.querySelector("[data-status]");
  };
  const say = (el, msg, ok) => {
    const box = statusBox(el);
    if (!box) { if (msg && !ok) alert(msg); return; }
    box.textContent = msg;
    box.hidden = !msg;
    box.className = "flash " + (ok ? "ok" : "error");
  };
  const run = async (el, fn, needsPasskey) => {
    if (el.disabled) return;
    if (needsPasskey && !supported()) {
      say(el, "This browser does not support passkeys. Use a recent browser, or sign in with a recovery code.", false);
      return;
    }
    el.disabled = true;
    say(el, "", true);
    try { await fn(); } catch (err) { say(el, explain(err), false); } finally { el.disabled = false; }
  };
  const assert = async (prefix) => {
    const opts = await post(prefix + "/options", {});
    const pk = opts.publicKey;
    pk.challenge = toBuf(pk.challenge);
    (pk.allowCredentials || []).forEach((c) => { c.id = toBuf(c.id); });
    const cred = await navigator.credentials.get({ publicKey: pk });
    if (!cred) throw new Error("No passkey was chosen. Try again.");
    const r = cred.response;
    await post(prefix + "/verify", {
      challengeId: opts.challengeId,
      credential: {
        id: cred.id, rawId: toB64u(cred.rawId), type: cred.type,
        response: {
          clientDataJSON: toB64u(r.clientDataJSON),
          authenticatorData: toB64u(r.authenticatorData),
          signature: toB64u(r.signature),
          userHandle: toB64u(r.userHandle),
        },
      },
    });
  };
  const register = async (body) => {
    const opts = await post("/auth/register/options", body);
    const pk = opts.publicKey;
    pk.challenge = toBuf(pk.challenge);
    pk.user.id = toBuf(pk.user.id);
    (pk.excludeCredentials || []).forEach((c) => { c.id = toBuf(c.id); });
    const cred = await navigator.credentials.create({ publicKey: pk });
    if (!cred) throw new Error("No passkey was created. Try again.");
    const r = cred.response;
    return post("/auth/register/verify", {
      challengeId: opts.challengeId,
      credential: {
        id: cred.id, rawId: toB64u(cred.rawId), type: cred.type,
        response: { clientDataJSON: toB64u(r.clientDataJSON), attestationObject: toB64u(r.attestationObject) },
      },
    });
  };
  const next = (el) => {
    const n = el.getAttribute("data-next") || "/";
    return n.charAt(0) === "/" && n.charAt(1) !== "/" ? n : "/";
  };
  const copy = (btn) => {
    const src = document.getElementById(btn.getAttribute("data-copy"));
    if (!src) return;
    const label = btn.getAttribute("data-label") || btn.textContent;
    btn.setAttribute("data-label", label);
    const done = (msg) => { btn.textContent = msg; setTimeout(() => { btn.textContent = label; }, 2000); };
    navigator.clipboard.writeText((src.innerText || src.textContent).trim()).then(
      () => done("Copied"),
      () => { getSelection().selectAllChildren(src); done("Press Ctrl+C"); },
    );
  };
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-login],[data-reauth],[data-logout],[data-add-passkey],[data-copy]");
    if (!t) return;
    e.preventDefault();
    if (t.hasAttribute("data-copy")) return copy(t);
    if (t.hasAttribute("data-login")) return run(t, async () => { await assert("/auth/login"); location.assign(next(t)); }, true);
    if (t.hasAttribute("data-reauth")) return run(t, async () => { await assert("/auth/reauth"); location.reload(); }, true);
    if (t.hasAttribute("data-add-passkey")) return run(t, async () => { await register({}); say(t, "Passkey added. You can now sign in with it.", true); }, true);
    if (t.hasAttribute("data-logout")) return run(t, async () => { await post("/auth/logout", {}); location.assign("/login"); }, false);
  });
  document.addEventListener("submit", (e) => {
    const f = e.target;
    const btn = f.querySelector("button[type=submit]") || f;
    if (f.hasAttribute("data-recover")) {
      e.preventDefault();
      return run(btn, async () => {
        await post("/auth/recover", { code: f.elements.code.value.trim() });
        location.assign(next(f));
      }, false);
    }
    if (f.hasAttribute("data-register")) {
      e.preventDefault();
      return run(btn, async () => {
        const body = {};
        ["name", "setupToken", "inviteToken"].forEach((k) => {
          if (f.elements[k]) body[k] = f.elements[k].value.trim();
        });
        if (!body.name) throw new Error("Enter your name.");
        const res = await register(body);
        const panel = document.querySelector("[data-codes-panel]");
        const list = document.querySelector("[data-codes]");
        (res.recoveryCodes || []).forEach((c) => {
          const li = document.createElement("li");
          li.textContent = c;
          list.appendChild(li);
        });
        f.hidden = true;
        panel.hidden = false;
        panel.querySelector("h2").focus();
      }, true);
    }
  });
})();
`;
