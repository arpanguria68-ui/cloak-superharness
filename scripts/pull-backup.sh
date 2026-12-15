#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Off-site copy and restore test, run on your own computer (Git Bash, macOS or Linux):
#   1. copies the newest encrypted archive from the server,
#   2. decrypts it with your private key into a temporary folder,
#   3. checks it holds a usable restore (vault files parse, .env has the vault passphrase),
#   4. deletes the decrypted copy and keeps only the encrypted archive.
#
#   scripts/pull-backup.sh ubuntu@SERVER [DEST_DIR] [SSH_KEY]
#
# The private key must be in your GnuPG keyring (see deploy/oracle/README-backups.md).
set -euo pipefail

HOST="${1:?usage: pull-backup.sh user@server [dest_dir] [ssh_key]}"
DEST="${2:-$HOME/swaparang-backups}"
KEY="${3:-$HOME/.ssh/cloak_vm}"
REMOTE_DIR="${BACKUP_DIR:-/var/backups/cloak}"
SSH=(ssh -i "$KEY" -o ConnectTimeout=15 "$HOST")

mkdir -p "$DEST"
LAST="$("${SSH[@]}" "ls -1t $REMOTE_DIR/cloak-*.tar.gz.gpg 2>/dev/null | head -1")"
[ -n "$LAST" ] || { echo "no backups on $HOST:$REMOTE_DIR" >&2; exit 1; }
AGE_H="$("${SSH[@]}" "echo \$(( (\$(date +%s) - \$(stat -c %Y $LAST)) / 3600 ))")"
NAME="$(basename "$LAST")"
if [ ! -s "$DEST/$NAME" ]; then
  scp -q -i "$KEY" "$HOST:$LAST" "$DEST/$NAME.part" && mv "$DEST/$NAME.part" "$DEST/$NAME"
fi
echo "copied $NAME ($AGE_H h old) to $DEST"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
gpg --batch --quiet --decrypt "$DEST/$NAME" | tar -C "$WORK" -xzf -

fail() { echo "RESTORE TEST FAILED: $*" >&2; exit 1; }
[ -d "$WORK/vault" ] || fail "no vault folder"
for f in users.json gateway.json; do
  [ -s "$WORK/vault/$f" ] || fail "vault/$f missing"
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$WORK/vault/$f" 2>/dev/null \
    || python -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf8"))' "$WORK/vault/$f" \
    || fail "vault/$f is not valid JSON"
done
[ -s "$WORK/env" ] || fail ".env missing"
grep -qE '^(SWAPARANG|CLOAK)_VAULT_PASSPHRASE=.+' "$WORK/env" || fail ".env has no SWAPARANG_VAULT_PASSPHRASE"
FILES="$(find "$WORK/vault" -type f | wc -l | tr -d ' ')"
echo "restore test ok: $FILES vault files, .env with passphrase, made $(cat "$WORK/created" 2>/dev/null), commit $(cut -c1-7 "$WORK/commit" 2>/dev/null)"
[ "$AGE_H" -le 26 ] || { echo "WARNING: newest backup is $AGE_H hours old: is the cron job running?" >&2; exit 2; }

# keep the newest 30 local copies
ls -1t "$DEST"/cloak-*.tar.gz.gpg | tail -n +31 | xargs -r rm -f
