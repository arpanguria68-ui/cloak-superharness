#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Encrypted backup of everything Swaparang cannot rebuild: vaults, users, keys, usage (data/vault),
# the .env (it holds CLOAK_VAULT_PASSPHRASE, without which vaults cannot be opened) and, when the
# Keycloak profile runs, its database.
#
# Archives are encrypted to a public key (GnuPG). The private key that opens them never lives on
# this server, so a copy of the backups alone exposes nothing. Run as root (cron), e.g.:
#   15 3 * * * /home/ubuntu/cloak-superharness/deploy/oracle/backup.sh >> /var/log/cloak-backup.log 2>&1
#
# Settings (environment or /etc/cloak-backup.conf):
#   BACKUP_DIR        where archives go            (default /var/backups/cloak)
#   BACKUP_KEEP_DAYS  days to keep archives         (default 14)
#   BACKUP_PUBKEY     public key file to encrypt to (default /etc/cloak-backup.pub.asc)
#   BACKUP_REMOTE     optional rclone destination for an off-site copy, e.g. "oci:cloak-backups"
set -euo pipefail

[ -f /etc/cloak-backup.conf ] && . /etc/cloak-backup.conf
HERE="$(cd "$(dirname "$0")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/cloak}"
BACKUP_KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
BACKUP_PUBKEY="${BACKUP_PUBKEY:-/etc/cloak-backup.pub.asc}"

log() { echo "$(date -u +%FT%TZ) cloak-backup: $*"; }
die() { log "FAILED: $*"; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root (the vault files are root-owned)"
[ -s "$BACKUP_PUBKEY" ] || die "no public key at $BACKUP_PUBKEY (see deploy/oracle/README-backups.md)"
[ -d "$HERE/data/vault" ] || die "no $HERE/data/vault"

umask 077
mkdir -p "$BACKUP_DIR"
chmod 755 "$BACKUP_DIR"   # archives are encrypted; the ubuntu user pulls them off-site
STAGE="$(mktemp -d)"
GNUPGHOME="$(mktemp -d)"
export GNUPGHOME
trap 'rm -rf "$STAGE" "$GNUPGHOME"' EXIT

# a consistent copy: the app writes files whole (write + rename), so copying them is safe
cp -a "$HERE/data/vault" "$STAGE/vault"
[ -f "$HERE/.env" ] && cp -a "$HERE/.env" "$STAGE/env"
if docker ps --format '{{.Names}}' | grep -q '^cloak-keycloak-db-1$'; then
  docker exec cloak-keycloak-db-1 pg_dumpall -U "${KEYCLOAK_DB_USER:-keycloak}" > "$STAGE/keycloak.sql" \
    || die "Keycloak database dump"
fi
git -C "$HERE" rev-parse HEAD > "$STAGE/commit" 2>/dev/null || true
date -u +%FT%TZ > "$STAGE/created"

NAME="cloak-$(date -u +%Y%m%d-%H%M%S).tar.gz.gpg"
gpg --batch --quiet --import "$BACKUP_PUBKEY"
FPR="$(gpg --batch --with-colons --list-keys | awk -F: '/^fpr:/ {print $10; exit}')"
[ -n "$FPR" ] || die "could not read the public key"
tar -C "$STAGE" -czf - . | gpg --batch --yes --trust-model always --encrypt --recipient "$FPR" -o "$BACKUP_DIR/$NAME.part"
mv "$BACKUP_DIR/$NAME.part" "$BACKUP_DIR/$NAME"
SIZE="$(du -h "$BACKUP_DIR/$NAME" | cut -f1)"

find "$BACKUP_DIR" -maxdepth 1 -name 'cloak-*.tar.gz.gpg' -mtime +"$BACKUP_KEEP_DAYS" -delete
find "$BACKUP_DIR" -maxdepth 1 -name '*.part' -mmin +60 -delete

if [ -n "${BACKUP_REMOTE:-}" ]; then
  command -v rclone >/dev/null || die "BACKUP_REMOTE is set but rclone is not installed"
  rclone copy "$BACKUP_DIR/$NAME" "$BACKUP_REMOTE" || die "off-site copy to $BACKUP_REMOTE"
fi

# readable by the ubuntu user so the PC can pull it; contents stay encrypted
chmod 644 "$BACKUP_DIR/$NAME"
date -u +%FT%TZ > "$BACKUP_DIR/last-ok"
chmod 644 "$BACKUP_DIR/last-ok"
log "ok $NAME ($SIZE), keeping $BACKUP_KEEP_DAYS days, $(ls "$BACKUP_DIR"/cloak-*.gpg | wc -l) archives"
