#!/bin/sh
# Removes the clify agent. Run as root.
#
#   uninstall.sh           stop and remove the agent, its units and the update timer;
#                          keep the deployer user, its containers, volumes and /etc/clify
#   uninstall.sh --purge   also stop every container, delete the deployer user with its home
#                          (images, volumes, data), its subuid ranges, /etc/clify and the
#                          firewall and cgroup drop-ins
set -eu

PURGE=0
DEPLOYER=deployer

case "${1:-}" in
"") ;;
--purge) PURGE=1 ;;
-h | --help)
	echo "usage: uninstall.sh [--purge]"
	exit 0
	;;
*)
	echo "usage: uninstall.sh [--purge]" >&2
	exit 1
	;;
esac

say() { printf '==> %s\n' "$*"; }

[ "$(id -u)" = 0 ] || {
	echo "error: run as root" >&2
	exit 1
}

say "Stopping the update timer"
systemctl disable --now clify-update.timer 2>/dev/null || true
systemctl stop clify-update.service 2>/dev/null || true

if id "$DEPLOYER" >/dev/null 2>&1; then
	say "Stopping the agent"
	systemctl --user -M "$DEPLOYER@" disable --now clify-agent.service 2>/dev/null || true
fi

say "Removing the agent binary and units"
rm -f /usr/local/bin/clify-agent /usr/local/bin/clify-agent.new
rm -f /etc/systemd/user/clify-agent.service
rm -f /etc/systemd/system/clify-update.service /etc/systemd/system/clify-update.timer
rm -rf /usr/local/lib/clify

if [ "$PURGE" = 1 ]; then
	if id "$DEPLOYER" >/dev/null 2>&1; then
		say "Removing user $DEPLOYER and all its containers and data"
		uid="$(id -u "$DEPLOYER")"
		loginctl disable-linger "$DEPLOYER" 2>/dev/null || true
		systemctl stop "user@$uid.service" 2>/dev/null || true
		pkill -KILL -u "$DEPLOYER" 2>/dev/null || true
		userdel -r "$DEPLOYER" 2>/dev/null || userdel "$DEPLOYER"
		sed -i "/^$DEPLOYER:/d" /etc/subuid /etc/subgid
	fi
	say "Removing /etc/clify, the firewall and the cgroup delegation drop-in"
	systemctl disable --now clify-firewall.service 2>/dev/null || true
	rm -f /etc/systemd/system/clify-firewall.service
	if command -v nft >/dev/null 2>&1; then
		nft delete table inet clify_firewall 2>/dev/null || true
	fi
	rm -f /etc/systemd/system/user@.service.d/clify-delegate.conf
	rm -rf /etc/clify
fi

systemctl daemon-reload

if [ "$PURGE" = 1 ]; then
	say "Purged. ufw rules, if --firewall used ufw, are left as they are."
else
	say "Removed. The $DEPLOYER user, its containers and data, /etc/clify and any firewall stay; use --purge to remove them."
fi
