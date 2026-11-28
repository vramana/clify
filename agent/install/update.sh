#!/bin/sh
# Signed agent update, run as root by clify-update.timer.
#
# Downloads the latest clify-agent and its signature, verifies the signature with the
# currently installed binary (whose embedded release key is the trust anchor), and replaces
# the binary only if the new version is newer. Then restarts the agent.
set -eu

URL="${CLIFY_UPDATE_URL:-}"
BIN=/usr/local/bin/clify-agent
DEPLOYER=deployer

log() { printf 'clify-update: %s\n' "$*"; }
die() {
	printf 'clify-update: error: %s\n' "$*" >&2
	exit 1
}

[ "$(id -u)" = 0 ] || die "run as root"
[ -n "$URL" ] || die "CLIFY_UPDATE_URL is not set (see /etc/clify/update.env)"
URL="${URL%/}"
[ -x "$BIN" ] || die "$BIN is missing"

case "$(uname -m)" in
x86_64 | amd64) ARCH=x86_64 ;;
aarch64 | arm64) ARCH=aarch64 ;;
*) die "unsupported architecture $(uname -m)" ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

NEW="$TMP/clify-agent"
curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$NEW" "$URL/clify-agent-$ARCH" ||
	die "cannot download $URL/clify-agent-$ARCH"
curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$NEW.sig" "$URL/clify-agent-$ARCH.sig" ||
	die "cannot download $URL/clify-agent-$ARCH.sig"

# Verified before the new binary ever runs.
"$BIN" verify-update "$NEW" "$NEW.sig" >/dev/null || die "signature check failed; keeping the installed agent"
chmod 0755 "$NEW"

CURRENT="$("$BIN" --version)"
LATEST="$("$NEW" --version)"
if [ "$CURRENT" = "$LATEST" ]; then
	log "already at $CURRENT"
	exit 0
fi
OLDEST="$(printf '%s\n%s\n' "$CURRENT" "$LATEST" | sort -V | head -n 1)"
if [ "$OLDEST" = "$LATEST" ]; then
	log "refusing to downgrade from $CURRENT to $LATEST"
	exit 0
fi

# Same directory as the target so the rename is atomic.
install -o root -g root -m 0755 "$NEW" "$BIN.new"
mv -f "$BIN.new" "$BIN"
log "updated $CURRENT -> $LATEST"

systemctl --user -M "$DEPLOYER@" restart clify-agent.service ||
	die "updated, but could not restart the agent"
