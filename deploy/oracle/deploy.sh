#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Update the running app to one commit of main: backup, pull, build, start, check, clean up.
#   ./deploy.sh <full commit id>    stops before touching the app when main is at another commit
#   ./deploy.sh rollback            back to the version that ran before the last update
# A new version that doesn't become healthy is replaced by the previous one. Only the app itself is
# updated: changes to the Caddyfile, OCR or models need their own "docker compose up -d".
set -euo pipefail

die() { echo "deploy: $*" >&2; exit 1; }
image_of() { sudo docker inspect cloak-cloak-1 --format '{{.Image}}'; }

start() {
  sudo docker compose up -d --no-build --no-deps cloak || return 1
  for _ in $(seq 60); do
    [ "$(sudo docker inspect cloak-cloak-1 --format '{{.State.Health.Status}}')" = healthy ] && return 0
    sleep 3
  done
  return 1
}

rollback() {
  rm -f "$LIVE"
  sudo docker tag cloak-cloak:rollback cloak-cloak:latest
  start || die "the previous version isn't healthy either: sudo docker logs cloak-cloak-1"
}

# in a function, so that git pull can replace this file while it runs
main() {
  cd "$(dirname "$0")"
  LIVE="$(git rev-parse --absolute-git-dir)/swaparang-live" # the commit this script last put live
  exec 9> /tmp/swaparang-deploy.lock
  flock -n 9 || die "another update is running"
  if [ "${1:-}" = rollback ]; then rollback; echo "deploy: rolled back"; return; fi
  [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]] || die "usage: deploy.sh <full commit id> | rollback"

  # the same version again would also take the place of the copy to go back to
  [ "$(cat "$LIVE" 2>/dev/null)" != "$1" ] || { echo "deploy: $1 is already live"; return; }
  git fetch -q origin main
  [ "$(git rev-parse origin/main)" = "$1" ] || die "main is at $(git rev-parse origin/main), not $1. Nothing changed."
  sudo ./backup.sh
  git merge -q --ff-only "$1"

  local old
  old="$(image_of)"
  sudo docker tag "$old" cloak-cloak:running # Docker may drop an image the moment the build takes its name
  sudo docker compose build -q cloak
  sudo docker tag cloak-cloak:running cloak-cloak:rollback
  start || { rollback; die "$1 didn't become healthy, so the previous version runs again"; }

  echo "$1" > "$LIVE"
  sudo docker image prune -f > /dev/null
  sudo docker builder prune -af --keep-storage 3GB > /dev/null 2>&1
  echo "deploy: $1 is live. $(df -h --output=pcent / | tail -1 | tr -d ' ') of the disk used"
}
main "$@"
exit
