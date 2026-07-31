#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────
# setup-caddy.sh — Install and configure Caddy as a reverse proxy
#                   with automatic HTTPS for the HGS-Cards game server.
#
# Usage:
#   sudo ./setup-caddy.sh <domain>          # e.g. sudo ./setup-caddy.sh cards.example.com
#   sudo ./setup-caddy.sh                   # interactive — prompts for domain
#
# Idempotent: safe to re-run (e.g. to change the domain).
# Targets Debian/Ubuntu. For other distros see docs/HTTPS-SETUP.md.
# ──────────────────────────────────────────────────────────────────────
set -euo pipefail

# ── Helpers ──────────────────────────────────────────────────────────
info()  { printf '\033[1;34m[INFO]\033[0m  %s\n' "$*"; }
ok()    { printf '\033[1;32m[OK]\033[0m    %s\n' "$*"; }
err()   { printf '\033[1;31m[ERROR]\033[0m %s\n' "$*" >&2; }

# ── Pre-flight checks ───────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  err "This script must be run as root (use sudo)."
  exit 1
fi

# ── Determine domain ────────────────────────────────────────────────
DOMAIN="${1:-}"
if [[ -z "$DOMAIN" ]]; then
  read -rp "Enter the domain name (e.g. cards.example.com): " DOMAIN
fi
if [[ -z "$DOMAIN" ]]; then
  err "Domain name is required."
  exit 1
fi

# ── Determine app port (default 3000) ───────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_PORT=3000
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  # Read PORT from .env if set
  ENV_PORT=$(grep -E '^PORT=' "$SCRIPT_DIR/.env" | cut -d= -f2 | tr -d '[:space:]')
  if [[ -n "$ENV_PORT" ]]; then
    APP_PORT="$ENV_PORT"
  fi
fi

# ── Install Caddy (Debian/Ubuntu) ───────────────────────────────────
if command -v caddy &>/dev/null; then
  ok "Caddy is already installed: $(caddy version)"
else
  info "Installing Caddy via official apt repository..."
  apt-get update -qq
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    | tee /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y -qq caddy
  ok "Caddy installed: $(caddy version)"
fi

# ── Write Caddyfile ─────────────────────────────────────────────────
CADDY_CONFIG="/etc/caddy/Caddyfile"
info "Writing Caddyfile to $CADDY_CONFIG (domain=$DOMAIN, proxy→localhost:$APP_PORT)"

cat > "$CADDY_CONFIG" <<EOF
$DOMAIN {
	reverse_proxy localhost:$APP_PORT
}
EOF

ok "Caddyfile written."

# ── Enable and (re)start Caddy ──────────────────────────────────────
info "Enabling and restarting Caddy service..."
systemctl enable caddy
systemctl restart caddy
ok "Caddy service is active."

# ── Summary ─────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────────"
info "Setup complete!"
echo ""
echo "  Domain:    $DOMAIN"
echo "  Proxy to:  localhost:$APP_PORT"
echo "  Caddyfile: $CADDY_CONFIG"
echo ""
echo "  Caddy will automatically provision a Let's Encrypt"
echo "  TLS certificate for $DOMAIN."
echo ""
echo "  Verify:"
echo "    systemctl status caddy"
echo "    curl -I https://$DOMAIN"
echo "────────────────────────────────────────────────────"
