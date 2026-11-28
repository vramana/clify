# /auth endpoints

Implemented by the Worker and Directory (`src/http.ts`, `src/directory/`). Called by the
inline script on UI pages (`src/ui/`). JSON in, JSON out. Binary fields are base64url
without padding. Errors: status 4xx with `{ "error": "<message>" }`.

Sessions use the cookie `clify_session` (HttpOnly, Secure, SameSite=Lax, 30 days). Every
non-GET request authenticated by cookie must carry `Origin: <PUBLIC_URL>`, or it gets 403.
The selected team is the cookie `clify_team` (team id), validated against membership.

## Registration (first owner, invite, or an extra passkey)

`POST /auth/register/options`

```json
{ "name": "Ada", "setupToken": "…" }            // first owner, needs SETUP_TOKEN
{ "name": "Ada", "inviteToken": "…" }           // team invite
{}                                              // signed in: add another passkey
```

→ `{ "challengeId": "…", "publicKey": { "challenge", "rp": { "id", "name" }, "user": { "id", "name", "displayName" }, "pubKeyCredParams": [{ "type": "public-key", "alg": -7 }, { "type": "public-key", "alg": -257 }], "authenticatorSelection": { "residentKey": "required", "userVerification": "preferred" }, "attestation": "none", "timeout": 300000, "excludeCredentials": [] } }`

`POST /auth/register/verify`

```json
{ "challengeId": "…", "credential": { "id", "rawId", "type": "public-key", "response": { "clientDataJSON", "attestationObject" } } }
```

→ `{ "ok": true, "recoveryCodes": ["…" x10] }` for a new user (shown once), `{ "ok": true }`
when adding a passkey. Sets `clify_session` for a new user.

## Sign in

`POST /auth/login/options` `{}` → `{ "challengeId", "publicKey": { "challenge", "rpId", "allowCredentials": [], "userVerification": "preferred", "timeout": 300000 } }`

`POST /auth/login/verify`

```json
{ "challengeId": "…", "credential": { "id", "rawId", "type": "public-key", "response": { "clientDataJSON", "authenticatorData", "signature", "userHandle" } } }
```

→ `{ "ok": true }` and sets `clify_session`.

`POST /auth/recover` `{ "code": "…" }` → `{ "ok": true }`, sets `clify_session`, burns the code.

`POST /auth/logout` → `{ "ok": true }`, clears the cookie.

## Re-authentication (approving destructive plans)

`POST /auth/reauth/options` and `POST /auth/reauth/verify`: same shapes as sign-in, only for
the signed-in user's passkeys. On success the session is marked verified for 5 minutes
(`UiContext.recentlyVerified`).
