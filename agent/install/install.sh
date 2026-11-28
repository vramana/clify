#!/bin/sh
# clify server install. Run as root:
#
#   curl -fsSL <release url>/install.sh | sudo sh -s -- --url https://clify.example.com --token <enrollment token>
#
# Options:
#   --url <control url>        public origin of the clify control plane (required)
#   --token <token>            one-time enrollment token from the UI (required)
#   --firewall                 drop all inbound traffic except replies (needs --allow-ssh-from or --no-ssh)
#   --allow-ssh-from <cidr>    with --firewall: keep SSH reachable from this range
#   --ssh-port <port>          SSH port for --allow-ssh-from (default 22)
#   --no-ssh                   with --firewall: accept that SSH becomes unreachable
#   --release-url <url>        where to download release assets (default: the release this script came from)
#   --update-url <url>         where the update timer looks for new releases
#   --assets <dir>             use release assets from a local directory instead of downloading
#
# What it changes is listed in docs/install.md.
set -eu

# Replaced by the release workflow.
RELEASE_URL="@RELEASE_URL@"
UPDATE_URL="@UPDATE_URL@"

CONTROL_URL=""
TOKEN=""
FIREWALL=0
SSH_FROM=""
SSH_PORT=22
NO_SSH=0
ASSETS=""
UPDATE_URL_SET=0
RELEASE_URL_SET=0

DEPLOYER=deployer
SUBID_COUNT=2000000
BIN=/usr/local/bin/clify-agent
LIB=/usr/local/lib/clify
ETC=/etc/clify

say() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

usage() {
	echo "usage: install.sh --url <control url> --token <enrollment token>"
	echo "         [--firewall (--allow-ssh-from <cidr> [--ssh-port <port>] | --no-ssh)]"
	echo "         [--release-url <url>] [--update-url <url>] [--assets <dir>]"
}

while [ $# -gt 0 ]; do
	case "$1" in
	--url)
		CONTROL_URL="${2:?--url needs a value}"
		shift 2
		;;
	--token)
		TOKEN="${2:?--token needs a value}"
		shift 2
		;;
	--firewall)
		FIREWALL=1
		shift
		;;
	--allow-ssh-from)
		SSH_FROM="${2:?--allow-ssh-from needs a CIDR}"
		shift 2
		;;
	--ssh-port)
		SSH_PORT="${2:?--ssh-port needs a value}"
		shift 2
		;;
	--no-ssh)
		NO_SSH=1
		shift
		;;
	--release-url)
		RELEASE_URL="${2:?--release-url needs a value}"
		RELEASE_URL_SET=1
		shift 2
		;;
	--update-url)
		UPDATE_URL="${2:?--update-url needs a value}"
		UPDATE_URL_SET=1
		shift 2
		;;
	--assets)
		ASSETS="${2:?--assets needs a directory}"
		shift 2
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		usage >&2
		die "unknown option $1"
		;;
	esac
done

# ---------------------------------------------------------------------------
# Checks
# ---------------------------------------------------------------------------

[ "$(id -u)" = 0 ] || die "run as root (curl ... | sudo sh -s -- ...)"
[ -n "$CONTROL_URL" ] || die "--url is required"
[ -n "$TOKEN" ] || die "--token is required"
case "$CONTROL_URL" in
https://*) ;;
*) die "--url must start with https://" ;;
esac
CONTROL_URL="${CONTROL_URL%/}"

case "$RELEASE_URL" in
@*@) [ -n "$ASSETS" ] || die "this install.sh has no release URL; pass --release-url or --assets" ;;
esac
RELEASE_URL="${RELEASE_URL%/}"
if [ "$RELEASE_URL_SET" = 1 ] && [ "$UPDATE_URL_SET" = 0 ]; then
	UPDATE_URL="$RELEASE_URL"
fi
UPDATE_URL="${UPDATE_URL%/}"
case "$UPDATE_URL" in
@*@) UPDATE_URL="" ;;
esac

if [ "$FIREWALL" = 1 ]; then
	if [ -z "$SSH_FROM" ] && [ "$NO_SSH" = 0 ]; then
		die "--firewall drops inbound SSH too. Pass --allow-ssh-from <cidr> to keep it, or --no-ssh to accept losing it"
	fi
	case "$SSH_PORT" in
	'' | *[!0-9]*) die "--ssh-port must be a number" ;;
	esac
	if [ -n "$SSH_FROM" ]; then
		case "$SSH_FROM" in
		*[!0-9a-fA-F.:/]*) die "--allow-ssh-from must be a CIDR like 203.0.113.0/24" ;;
		esac
	fi
fi

case "$(uname -m)" in
x86_64 | amd64) ARCH=x86_64 ;;
aarch64 | arm64) ARCH=aarch64 ;;
*) die "unsupported architecture $(uname -m)" ;;
esac

[ -r /etc/os-release ] || die "cannot read /etc/os-release"
# shellcheck disable=SC1091
. /etc/os-release
FAMILY=""
for id in ${ID:-} ${ID_LIKE:-}; do
	case "$id" in
	debian | ubuntu)
		FAMILY=debian
		break
		;;
	fedora | rhel | centos | rocky | almalinux)
		FAMILY=rhel
		break
		;;
	esac
done
[ -n "$FAMILY" ] || die "unsupported distribution ${ID:-unknown}; Debian, Ubuntu, Fedora and RHEL-likes are supported"

command -v systemctl >/dev/null 2>&1 || die "systemd is required"
[ "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs ] ||
	die "cgroup v2 is required; boot with systemd.unified_cgroup_hierarchy=1"

# ---------------------------------------------------------------------------
# Packages
# ---------------------------------------------------------------------------

say "Installing packages"
if [ "$FAMILY" = debian ]; then
	export DEBIAN_FRONTEND=noninteractive
	apt-get update -q
	apt-get install -y -q podman uidmap slirp4netns curl ca-certificates \
		dbus-user-session systemd-container
	apt-get install -y -q passt || warn "passt is not available; podman will use slirp4netns"
	if [ "$FIREWALL" = 1 ] && ! command -v ufw >/dev/null 2>&1; then
		apt-get install -y -q nftables
	fi
else
	dnf install -y -q podman slirp4netns shadow-utils curl ca-certificates
	dnf install -y -q passt || warn "passt is not available; podman will use slirp4netns"
	if [ "$FIREWALL" = 1 ]; then
		dnf install -y -q nftables
	fi
fi

version_ge() {
	[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n 1)" = "$2" ]
}

PODMAN_VERSION="$(podman version --format '{{.Client.Version}}' 2>/dev/null || podman --version | awk '{print $3}')"
version_ge "$PODMAN_VERSION" 4.4 || die "podman $PODMAN_VERSION is too old; 4.4 or newer is required (Quadlet)"
if ! version_ge "$PODMAN_VERSION" 5.0; then
	warn "podman $PODMAN_VERSION is older than 5.0: health-gated starts (Notify=healthy) are unavailable"
fi

# ---------------------------------------------------------------------------
# The deployer user
# ---------------------------------------------------------------------------

say "Setting up user $DEPLOYER"
if ! id "$DEPLOYER" >/dev/null 2>&1; then
	useradd --create-home --user-group --shell /bin/bash "$DEPLOYER"
fi
passwd -l "$DEPLOYER" >/dev/null 2>&1 || true
for group in $(id -nG "$DEPLOYER"); do
	case "$group" in
	sudo | wheel | admin | root | docker)
		die "$DEPLOYER is in group $group; it must not have elevated rights"
		;;
	esac
done
if [ -e "/etc/sudoers.d/$DEPLOYER" ]; then
	die "/etc/sudoers.d/$DEPLOYER exists; $DEPLOYER must not have sudo"
fi
DEPLOYER_UID="$(id -u "$DEPLOYER")"
DEPLOYER_HOME="$(getent passwd "$DEPLOYER" | cut -d: -f6)"

# --userns=auto hands each container its own slice of these ranges.
ensure_subids() {
	file="$1"
	touch "$file"
	total="$(awk -F: -v u="$DEPLOYER" '$1 == u { s += $3 } END { print s + 0 }' "$file")"
	if [ "$total" -lt "$SUBID_COUNT" ]; then
		sed -i "/^$DEPLOYER:/d" "$file"
		start="$(awk -F: '{ e = $2 + $3; if (e > m) m = e } END { print (m < 100000 ? 100000 : m) }' "$file")"
		printf '%s:%s:%s\n' "$DEPLOYER" "$start" "$SUBID_COUNT" >>"$file"
	fi
}
ensure_subids /etc/subuid
ensure_subids /etc/subgid

say "Delegating cgroup controllers to user sessions"
mkdir -p /etc/systemd/system/user@.service.d
cat >/etc/systemd/system/user@.service.d/clify-delegate.conf <<'EOF'
[Service]
Delegate=cpu cpuset io memory pids
EOF
systemctl daemon-reload

loginctl enable-linger "$DEPLOYER"
systemctl restart "user@$DEPLOYER_UID.service"
i=0
while [ ! -S "/run/user/$DEPLOYER_UID/bus" ]; do
	i=$((i + 1))
	[ "$i" -le 30 ] || die "the user manager for $DEPLOYER did not start"
	sleep 1
done
controllers="/sys/fs/cgroup/user.slice/user-$DEPLOYER_UID.slice/user@$DEPLOYER_UID.service/cgroup.controllers"
for c in cpu memory pids; do
	grep -qw "$c" "$controllers" 2>/dev/null || warn "cgroup controller $c is not delegated to $DEPLOYER"
done

as_deployer() {
	(cd / && runuser -u "$DEPLOYER" -- env HOME="$DEPLOYER_HOME" \
		XDG_RUNTIME_DIR="/run/user/$DEPLOYER_UID" \
		DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$DEPLOYER_UID/bus" "$@")
}

# Picks up new subuid ranges if podman was used before.
as_deployer podman system migrate >/dev/null 2>&1 || true

# ---------------------------------------------------------------------------
# Release assets
# ---------------------------------------------------------------------------

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fetch() {
	if [ -n "$ASSETS" ]; then
		cp "$ASSETS/$1" "$TMP/$1"
	else
		curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$TMP/$1" "$RELEASE_URL/$1" ||
			die "cannot download $RELEASE_URL/$1"
	fi
}

say "Downloading clify-agent for $ARCH"
AGENT="clify-agent-$ARCH"
for f in "$AGENT" "$AGENT.sig" update.sh uninstall.sh policy.default.toml \
	clify-agent.service clify-update.service clify-update.timer; do
	fetch "$f"
done
chmod 0755 "$TMP/$AGENT"
# The first install trusts TLS to the release host; this only checks the signature format
# and that the binary runs here. Later updates are verified with the installed binary.
"$TMP/$AGENT" verify-update "$TMP/$AGENT" "$TMP/$AGENT.sig" >/dev/null ||
	die "release signature check failed"
AGENT_SHA256="$(sha256sum "$TMP/$AGENT" | awk '{print $1}')"
AGENT_VERSION="$("$TMP/$AGENT" --version)"

install -d -o root -g root -m 0755 "$ETC" "$LIB"
install -o root -g root -m 0755 "$TMP/$AGENT" "$BIN.new"
mv -f "$BIN.new" "$BIN"
install -o root -g root -m 0755 "$TMP/update.sh" "$LIB/update.sh"
install -o root -g root -m 0755 "$TMP/uninstall.sh" "$LIB/uninstall.sh"
if [ -f "$ETC/policy.toml" ]; then
	say "Keeping existing $ETC/policy.toml"
else
	install -o root -g root -m 0644 "$TMP/policy.default.toml" "$ETC/policy.toml"
fi
if [ -n "$UPDATE_URL" ]; then
	printf 'CLIFY_UPDATE_URL=%s\n' "$UPDATE_URL" >"$ETC/update.env"
	chmod 0644 "$ETC/update.env"
else
	warn "no update URL known; pass --update-url to enable signed updates"
fi

install -d -m 0755 /etc/systemd/user
install -o root -g root -m 0644 "$TMP/clify-agent.service" /etc/systemd/user/clify-agent.service
install -o root -g root -m 0644 "$TMP/clify-update.service" /etc/systemd/system/clify-update.service
install -o root -g root -m 0644 "$TMP/clify-update.timer" /etc/systemd/system/clify-update.timer
systemctl daemon-reload
systemctl enable --now clify-update.timer

# ---------------------------------------------------------------------------
# Enrollment and the agent unit
# ---------------------------------------------------------------------------

if [ -f "$DEPLOYER_HOME/.config/clify/agent.toml" ]; then
	say "Already enrolled; keeping $DEPLOYER_HOME/.config/clify/agent.toml"
else
	say "Enrolling with $CONTROL_URL"
	as_deployer "$BIN" enroll "$CONTROL_URL" "$TOKEN" || die "enrollment failed"
fi

systemctl --user -M "$DEPLOYER@" daemon-reload
systemctl --user -M "$DEPLOYER@" enable clify-agent.service
systemctl --user -M "$DEPLOYER@" restart clify-agent.service

# ---------------------------------------------------------------------------
# Firewall
# ---------------------------------------------------------------------------

FIREWALL_SUMMARY="unchanged"
if [ "$FIREWALL" = 1 ]; then
	warn "inbound traffic is now dropped except replies to outbound connections"
	if command -v ufw >/dev/null 2>&1; then
		ufw default deny incoming
		ufw default allow outgoing
		if [ -n "$SSH_FROM" ]; then
			ufw allow from "$SSH_FROM" to any port "$SSH_PORT" proto tcp
		fi
		ufw --force enable
		FIREWALL_SUMMARY="ufw: inbound denied"
	else
		ssh_rule=""
		if [ -n "$SSH_FROM" ]; then
			case "$SSH_FROM" in
			*:*) ssh_rule="ip6 saddr $SSH_FROM tcp dport $SSH_PORT accept" ;;
			*) ssh_rule="ip saddr $SSH_FROM tcp dport $SSH_PORT accept" ;;
			esac
		fi
		cat >"$ETC/firewall.nft" <<EOF
# Written by clify install.sh. Loaded at boot by clify-firewall.service.
table inet clify_firewall
delete table inet clify_firewall
table inet clify_firewall {
	chain input {
		type filter hook input priority filter; policy drop;
		ct state established,related accept
		ct state invalid drop
		iif "lo" accept
		ip protocol icmp icmp type { echo-request, destination-unreachable, time-exceeded } accept
		meta l4proto ipv6-icmp accept
		ip6 saddr fe80::/10 udp dport 546 accept
		$ssh_rule
	}
}
EOF
		NFT="$(command -v nft)"
		cat >/etc/systemd/system/clify-firewall.service <<EOF
[Unit]
Description=clify inbound firewall
Before=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$NFT -f $ETC/firewall.nft

[Install]
WantedBy=multi-user.target
EOF
		systemctl daemon-reload
		systemctl enable clify-firewall.service
		systemctl restart clify-firewall.service
		FIREWALL_SUMMARY="nftables table inet clify_firewall: inbound dropped"
	fi
	if [ -n "$SSH_FROM" ]; then
		FIREWALL_SUMMARY="$FIREWALL_SUMMARY, SSH (port $SSH_PORT) allowed from $SSH_FROM"
	else
		FIREWALL_SUMMARY="$FIREWALL_SUMMARY, SSH blocked"
	fi
fi

cat <<EOF

clify agent installed.

  agent        $BIN ($AGENT_VERSION)
  sha256       $AGENT_SHA256
               compare with the checksum on the release page
  user         $DEPLOYER (uid $DEPLOYER_UID, no sudo, lingering)
  policy       $ETC/policy.toml
  agent unit   systemctl --user -M $DEPLOYER@ status clify-agent
  logs         journalctl _SYSTEMD_USER_UNIT=clify-agent.service
  updates      clify-update.timer (daily, signed) from ${UPDATE_URL:-<not configured>}
  firewall     $FIREWALL_SUMMARY
  podman       $PODMAN_VERSION
  uninstall    sudo $LIB/uninstall.sh [--purge]

The server should show as connected in the clify UI within a minute.
EOF
