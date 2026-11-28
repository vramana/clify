# Installing the clify agent on a server

```sh
curl -fsSL https://github.com/<owner>/<repo>/releases/latest/download/install.sh \
  | sudo sh -s -- --url https://clify.example.com --token <enrollment token>
```

The enrollment token comes from **Servers → Add server** in the UI and works once.
Supported: Debian 12+, Ubuntu 22.04+, Fedora, RHEL 9 and its rebuilds, on x86_64 or aarch64,
with systemd and cgroup v2. Podman 4.4 is the minimum (Quadlet); 5.0 or newer is recommended
because health-gated starts (`Notify=healthy`) need it.

Options:

| Option                    | Meaning                                                                      |
| ------------------------- | ---------------------------------------------------------------------------- |
| `--url <url>`             | Control plane origin (https only). Required.                                 |
| `--token <token>`         | One-time enrollment token. Required.                                         |
| `--firewall`              | Drop all inbound traffic except replies. Needs one of the next two.          |
| `--allow-ssh-from <cidr>` | With `--firewall`: keep SSH open from this range (`--ssh-port`, default 22). |
| `--no-ssh`                | With `--firewall`: accept that SSH becomes unreachable.                      |
| `--release-url <url>`     | Download assets from here instead of the release the script came from.       |
| `--update-url <url>`      | Where the update timer looks (default: the latest GitHub release).           |
| `--assets <dir>`          | Take assets from a local directory (air-gapped installs, testing).           |

## What the script changes

- **Packages**: `podman`, `passt` (falls back to `slirp4netns`), `uidmap` or `shadow-utils`,
  `curl`, `ca-certificates`; on Debian and Ubuntu also `dbus-user-session` and
  `systemd-container` (for `systemctl --user -M`). `nftables` with `--firewall` when `ufw`
  is absent.
- **User `deployer`**: created with a home directory, shell `/bin/bash`, a locked password
  and no sudo. The script stops if `deployer` already belongs to `sudo`, `wheel`, `admin`,
  `root` or `docker`.
- **Subordinate IDs**: one range of 2,000,000 IDs in `/etc/subuid` and `/etc/subgid`, enough
  for `--userns=auto` to give every container its own user namespace.
- **Lingering**: `loginctl enable-linger deployer`, so its user services run without a login.
- **cgroup delegation**: `/etc/systemd/system/user@.service.d/clify-delegate.conf` with
  `Delegate=cpu cpuset io memory pids`, so container and build memory limits work rootless.
  The user manager of `deployer` is restarted to pick it up.
- **Policy**: `/etc/clify/policy.toml` (root:root, 0644) from `policy.default.toml`, unless the
  file already exists. The agent enforces it whatever the control plane asks for: allowed
  registries and capabilities, memory caps, the host port range. Edit it as root and restart
  the agent.
- **Binary**: `/usr/local/bin/clify-agent` (root:root, 0755); `update.sh` and `uninstall.sh` in
  `/usr/local/lib/clify/`. `deployer` cannot modify any of them.
- **Units**:
  - `/etc/systemd/user/clify-agent.service`, enabled for `deployer` only
    (`systemctl --user -M deployer@ status clify-agent`).
  - `/etc/systemd/system/clify-update.{service,timer}`: a root timer that runs daily with up
    to six hours of random delay. Its URL is in `/etc/clify/update.env`.
- **Enrollment**: runs `clify-agent enroll` as `deployer`, which writes
  `~deployer/.config/clify/agent.toml` (0600) with the server id and agent token. Skipped when
  that file exists, so re-running the script upgrades in place.
- **Firewall** (`--firewall` only): with `ufw` installed, `ufw default deny incoming` plus an
  SSH rule; otherwise the nftables table `inet clify_firewall` in `/etc/clify/firewall.nft`,
  loaded at boot by `clify-firewall.service`. It accepts replies, loopback, ICMP essentials and
  DHCPv6 replies, and SSH from `--allow-ssh-from`. clify needs no inbound ports: apps are
  reached through Cloudflare Tunnel and the agent dials out.

Nothing else on the host changes. The agent never runs as root and has no shell or PTY
command.

## Trust model

**First install.** You trust TLS to GitHub (or your `--release-url`) for `install.sh` and the
binary it downloads. The script runs the downloaded binary's `verify-update` on itself, which
only checks that the signature file is well formed and that the binary runs on this host; it
is not an independent check, because the key it verifies with comes from the same download.
The script prints the binary's SHA-256: compare it with `SHA256SUMS` on the release page, or
build the agent yourself and pass it with `--assets`.

**Updates.** `clify-update.timer` runs `update.sh` as root:

1. downloads `clify-agent-<arch>` and `clify-agent-<arch>.sig` from the update URL,
2. verifies the Ed25519 signature with the **installed** binary
   (`clify-agent verify-update <new> <sig>`), whose release public key was compiled in;
   the new binary is not executed before this succeeds,
3. compares `--version` and skips equal or older versions (no downgrades),
4. installs the new binary next to the old one and renames it into place (atomic),
5. restarts the agent with `systemctl --user -M deployer@ restart clify-agent`.

A compromised download host can therefore stop updates but cannot push a binary. A
compromised control plane cannot update the agent at all: updates do not go through it.

**Signing key.** Generated once, offline, with OpenSSL 3:

```sh
openssl genpkey -algorithm ed25519 -out release-signing.pem
gh secret set RELEASE_SIGNING_KEY < release-signing.pem
```

The release workflow (`.github/workflows/release.yml`) derives the public key from that
secret, compiles it into the binaries (`CLIFY_RELEASE_PUBLIC_KEY`) and signs each binary over
its raw bytes with `openssl pkeyutl -sign -rawin`. A `.sig` file holds the raw 64-byte
signature; base64 is accepted too. Builds without the key refuse every update.

To check a release by hand:

```sh
openssl pkey -in release-signing.pem -pubout -out release-signing.pub.pem
openssl pkeyutl -verify -pubin -inkey release-signing.pub.pem -rawin \
  -in clify-agent-x86_64 -sigfile clify-agent-x86_64.sig
```

## Uninstall

```sh
sudo /usr/local/lib/clify/uninstall.sh          # agent, units and update timer
sudo /usr/local/lib/clify/uninstall.sh --purge  # also deployer, its containers and data
```

Without `--purge` the `deployer` user, its containers, images and volumes, `/etc/clify` and
any firewall rules stay; containers keep running under their own units. `--purge` stops
them, deletes `deployer` with its home (all images, volumes and database data), its subuid
ranges, `/etc/clify`, the nftables firewall and the cgroup drop-in. `ufw` rules are left as
they are. Remove the server in the UI as well, which revokes its agent token.
