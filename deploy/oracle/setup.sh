#!/usr/bin/env bash
# Swaparang on an Oracle Cloud Always Free Ampere A1 VM (Ubuntu 22.04 / 24.04, ARM64).
#
#   sudo ./setup.sh                          # HTTPS at <public-ip>.sslip.io
#   sudo ./setup.sh swaparang.example.com you@example.com
#   SKIP_INSTALL=1 ./setup.sh localhost      # any Docker host: skip installing Docker and the VM firewall
#
# Installs Docker from Ubuntu's repositories, opens ports 80/443 in the VM firewall, writes .env with
# fresh secrets (only if it does not exist), builds and starts the stack, and pulls the small models.
# Also open 80/443 (TCP) and 443 (UDP) in the VCN security list in the Oracle console: see README.
set -euo pipefail

cd "$(dirname "$0")"

DOMAIN="${1:-}"
EMAIL="${2:-}"

if [ "${SKIP_INSTALL:-}" != "1" ]; then
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo (or SKIP_INSTALL=1 on a host that already has Docker)."; exit 1; }

echo "==> Docker"
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y docker.io
fi
if ! docker compose version >/dev/null 2>&1; then
  apt-get install -y docker-compose-v2 || apt-get install -y docker-compose-plugin
fi
systemctl enable --now docker
if [ -n "${SUDO_USER:-}" ]; then usermod -aG docker "$SUDO_USER" || true; fi

echo "==> VM firewall: allow 80/443 (Oracle's Ubuntu images reject them by default)"
for rule in "tcp 80" "tcp 443" "udp 443"; do
  set -- $rule
  iptables -C INPUT -p "$1" --dport "$2" -m state --state NEW -j ACCEPT 2>/dev/null ||
    iptables -I INPUT 5 -p "$1" --dport "$2" -m state --state NEW -j ACCEPT
done
if command -v netfilter-persistent >/dev/null 2>&1; then netfilter-persistent save; else
  DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent && netfilter-persistent save
fi
else
  echo "==> SKIP_INSTALL=1: using the Docker already on this host; firewall untouched"
  docker compose version >/dev/null 2>&1 || { echo "Docker with the compose plugin is required."; exit 1; }
fi

echo "==> Configuration"
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  if [ -z "$DOMAIN" ]; then
    IP="$(curl -fsS --max-time 5 https://api.ipify.org || true)"
    [ -n "$IP" ] || { echo "Could not find the public IP. Run: sudo ./setup.sh <domain> [email]"; exit 1; }
    DOMAIN="${IP//./-}.sslip.io"
  fi
  ADMIN_PASSWORD="$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)"
  sed -i \
    -e "s|^SWAPARANG_DOMAIN=.*|SWAPARANG_DOMAIN=${DOMAIN}|" \
    -e "s|^ACME_EMAIL=.*|ACME_EMAIL=${EMAIL}|" \
    -e "s|^SWAPARANG_VAULT_PASSPHRASE=.*|SWAPARANG_VAULT_PASSPHRASE=$(openssl rand -hex 32)|" \
    -e "s|^SWAPARANG_GATEWAY_SECRET=.*|SWAPARANG_GATEWAY_SECRET=$(openssl rand -hex 32)|" \
    -e "s|^SWAPARANG_ADMIN_PASSWORD=.*|SWAPARANG_ADMIN_PASSWORD=${ADMIN_PASSWORD}|" \
    .env
  echo "    Wrote .env for https://${DOMAIN}"
  echo "    First admin: user 'admin', password: ${ADMIN_PASSWORD}"
  echo "    (shown once; it is also in .env until you remove it after signing in)"
else
  echo "    Keeping the existing .env"
  DOMAIN="$(grep -E '^(SWAPARANG|CLOAK)_DOMAIN=' .env | head -1 | cut -d= -f2-)"
fi
# Secrets for the optional Keycloak sign-in and vLLM profiles: filled only where the line is present and blank
sed -i \
  -e "s|^KEYCLOAK_DB_PASSWORD=$|KEYCLOAK_DB_PASSWORD=$(openssl rand -hex 24)|" \
  -e "s|^KEYCLOAK_ADMIN_PASSWORD=$|KEYCLOAK_ADMIN_PASSWORD=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)|" \
  -e "s|^CLOAK_OIDC_CLIENT_SECRET=$|CLOAK_OIDC_CLIENT_SECRET=$(openssl rand -hex 32)|" \
  -e "s|^SWAPARANG_OIDC_CLIENT_SECRET=$|SWAPARANG_OIDC_CLIENT_SECRET=$(openssl rand -hex 32)|" \
  .env
mkdir -p data/vault
# The container runs as the unprivileged node user (uid 1000)
if [ "$(id -u)" -eq 0 ]; then chown -R 1000:1000 data; else chown -R 1000:1000 data 2>/dev/null || echo "    (could not chown data to uid 1000; make sure the container can write to it)"; fi

echo "==> Build and start"
docker compose up -d --build
echo "==> Pulling models (first run downloads about 5.2 GB; this can take a while)"
docker compose logs -f ollama-pull &
LOGS=$!
docker compose wait ollama-pull >/dev/null 2>&1 || true
kill "$LOGS" 2>/dev/null || true

cat <<EOF

Swaparang is starting at https://${DOMAIN}
  Web app + Gateway card:   https://${DOMAIN}/
  OpenAI-compatible API:    https://${DOMAIN}/v1        (key: create on the Gateway card)
  Remote MCP:               https://${DOMAIN}/mcp       (Authorization: Bearer <swp_ key>)
  Usage for a key:          https://${DOMAIN}/v1/usage
Status: docker compose ps     Logs: docker compose logs -f cloak

After signing in, create a Swaparang key on the Gateway card and run the safe post-deploy check:
  docker compose exec -e SWAPARANG_CHECK_KEY=swp_... cloak node scripts/post-deploy-check.mjs https://${DOMAIN}
EOF
