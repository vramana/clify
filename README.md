# clify

A self-hosted PaaS in the spirit of Coolify, rebuilt for Cloudflare's free tier.

- **Control plane**: one Cloudflare Worker and three SQLite Durable Objects (Directory, Team,
  Server). No KV, D1, Queues, Workflows, Cron Triggers or R2.
- **Servers**: a small Rust agent per server, running as an unprivileged `deployer` user with
  rootless Podman and Quadlet. It connects out over one WebSocket and accepts only typed
  commands. App traffic comes in through Cloudflare Tunnel, so servers need no inbound ports.
- **Configuration**: resources live in a `coolify.json` in your repository, a strict subset of
  Coolify's v1 format. A push plans it; safe changes apply, destructive ones wait for approval.

Why each piece is the way it is: [`docs/decisions.md`](docs/decisions.md) and
[`docs/architecture.html`](docs/architecture.html).

## Layout

| Path                 | What                                                                 |
| -------------------- | -------------------------------------------------------------------- |
| `apps/control-plane` | Worker, Durable Objects, server-rendered UI                          |
| `packages/protocol`  | Agent wire protocol (Effect Schema) and shared JSON fixtures         |
| `packages/config`    | `coolify.json` parser, planner, variables, lowering to deploy specs  |
| `packages/templates` | Coolify service templates and Compose files to deploy specs          |
| `agent`              | Rust agent, install scripts, release signing                         |
| `docs`               | Decisions, `/auth` API, install and trust model, upstream references |

## Develop

Bun 1.4 is the only JavaScript tool: package manager, formatter, typechecker and test runner.

```bash
bun install
```

```bash
bun run check
```

```bash
bun run check:agent
```

`check` runs `bun fmt --check`, `bun check` and `bun test`. `check:agent` runs `cargo fmt`,
`cargo clippy -D warnings` and `cargo test`.

Run the control plane locally with a `apps/control-plane/.dev.vars` containing `MASTER_KEY`
(base64 of 32 random bytes) and `SETUP_TOKEN`:

```bash
cd apps/control-plane && bun run dev
```

Open http://localhost:8787/setup to register the first owner with a passkey.

## Deploy

1. Set `PUBLIC_URL` (and `RELEASES_URL` if you publish agent releases elsewhere) in
   `apps/control-plane/wrangler.jsonc`.
2. Add the secrets and deploy:

```bash
cd apps/control-plane && bun x wrangler secret put MASTER_KEY
```

```bash
cd apps/control-plane && bun x wrangler secret put SETUP_TOKEN
```

```bash
cd apps/control-plane && bun run deploy
```

3. In the UI: register the owner at `/setup`, create the GitHub App under **GitHub**, add a
   Cloudflare API token (Tunnel and DNS edit for your zones) and an age public key under
   **Settings**, then **Add server** and run the install command it shows on your VPS.
4. Link a repository that has a `coolify.json` under **Repositories** and push.

Agent releases are built and signed by `.github/workflows/release.yml` on `v*` tags; see
[`docs/install.md`](docs/install.md) for what the install script changes and how updates are
verified.

## Status

Every module has unit tests, and the Worker, Durable Objects, passkey setup and sign-in, and
all UI pages have been exercised in workerd and Chromium. Not yet run for real: the agent
against Podman and systemd, the install scripts on a host, Cloudflare and GitHub API calls,
S3 backups, and the release workflow.
