# Decisions

The full reasoning, with diagrams, is in `architecture.html`. This file is the short list
that code must follow.

## Control plane

1. Cloudflare only: **Workers** (including static assets) and **SQLite Durable Objects**.
   No KV, D1, Queues, Workflows, Cron Triggers or R2.
2. Three Durable Object classes:
   - `DirectoryDO` (one, name `directory`): users, passkeys, sessions, API tokens, teams,
     invites, GitHub App credentials, installation → team, agent tokens, enrollment tokens,
     domain claims.
   - `TeamDO` (one per team): repo links, `coolify.json` revisions and approvals, resource
     state, encrypted variables, Cloudflare token, S3 storages, backup key, alert webhook,
     backup schedules (alarm).
   - `ServerDO` (one per server): the agent WebSocket, serial command queue, command
     records, port allocations, last-seen time and latest metrics.
3. Self-hosted, teams kept, **no billing** of any kind.
4. Free-tier budget: hibernatable WebSockets only (agents; no browser WebSockets), no
   metrics history, no polling timers, logs sent as a final tail, not streamed.
5. Secrets at rest: AES-256-GCM with a key derived from the `MASTER_KEY` Worker secret.
   Tokens are stored as SHA-256 hashes.

## Configuration

6. Resources are defined only in `coolify.json`, a **strict subset** of Coolify's v1 format
   (`docs/upstream/coolify-json.md`, `docs/upstream/coolify.v1.schema.json`). An unsupported
   key fails the plan with an error naming it. `x-` keys are allowed.
7. Supported resource types: `application` (Dockerfile builds only), `service` (Coolify
   template or Compose), `postgresql`, `redis`.
8. Every container must have a memory limit or the plan fails: `limits.memory` for
   applications and databases, `x-memory` (`{ "default": "256m", "<service>": "512m" }`)
   for services.
9. A push plans the file. Safe changes apply automatically; removals and replacements wait
   for approval in the UI. Plans apply all or nothing. Rollback is `git revert`.
10. GitHub is the only forge, through one GitHub App per install.
11. Minimal UI: passkey login, members and invites, API tokens, GitHub App, servers,
    integrations, repo links and write-only variables, approvals, read-only status.
    No terminal.

## Servers

12. Rootless Podman with Quadlet under one unprivileged user, `deployer`, without sudo.
    Root is used only by the install script and the signed-update timer.
13. App traffic only through Cloudflare Tunnel (`cloudflared` per server). No inbound ports.
    An app and the databases it uses must be on the same server.
14. The agent (Rust) dials out over one WebSocket and accepts only typed commands:
    build, deploy, stop, remove, logs, health, backup, restore, cleanup, tunnel.
    No shell, no PTY.
15. `/etc/clify/policy.toml` (root-owned) is enforced by the agent: allowed registries,
    allowed capabilities, memory caps, host port range. No privileged containers, socket
    mounts, host paths, host networking or public ports. No template opt-ins.
16. Builds run on the target server: one at a time, in their own cgroup with a memory cap,
    killed first under memory pressure, refused when free memory is below the cap. Source
    comes from a GitHub tarball with a one-hour read-only installation token.
17. Containers: `no-new-privileges`, all capabilities dropped then policy-allowed ones added,
    separate user namespace each (`--userns=auto`), size-capped logs. Databases get the
    lowest OOM priority.
18. Backups are encrypted with the team's age public key before upload; the S3 key can only
    upload. Restore takes read credentials and the age identity at restore time.
