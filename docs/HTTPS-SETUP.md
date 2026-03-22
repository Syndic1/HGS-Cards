# HTTPS Setup with Caddy

The game server runs over HTTP internally. [Caddy](https://caddyserver.com/) sits in front of it as a reverse proxy, handling TLS termination with **automatic Let's Encrypt certificates**.

```
  Internet          ┌───────────┐          ┌──────────────┐
  ──── HTTPS ────▶  │   Caddy   │── HTTP ─▶│  Node (3000) │
  (443)             │  (TLS)    │          │  Express+IO  │
                    └───────────┘          └──────────────┘
```

## Prerequisites

- **Linux server** (Debian/Ubuntu for the automated script; see [Manual Setup](#manual-setup) for other distros)
- **Domain name** with DNS A record pointing to the server's public IP
- **Ports 80 and 443** open in your firewall (Caddy needs port 80 for the ACME challenge)
- **Node app running** on port 3000 (or whichever port is set in `.env`)

## Quick Setup (Debian/Ubuntu)

```bash
sudo ./setup-caddy.sh yourdomain.com
```

This single command will:
1. Install Caddy from the official apt repo (if not already installed)
2. Write a Caddyfile to `/etc/caddy/Caddyfile`
3. Enable and start the Caddy systemd service
4. Caddy automatically provisions a Let's Encrypt TLS certificate

Verify it worked:
```bash
systemctl status caddy
curl -I https://yourdomain.com
```

## Manual Setup

For non-Debian distros or if you prefer to configure manually:

1. **Install Caddy** — see [official install docs](https://caddyserver.com/docs/install).

2. **Create the Caddyfile** at `/etc/caddy/Caddyfile`:
   ```
   yourdomain.com {
       reverse_proxy localhost:3000
   }
   ```

3. **Start Caddy**:
   ```bash
   sudo systemctl enable caddy
   sudo systemctl start caddy
   ```

## Local Development

For local testing, you can run Caddy directly from the project root:

```bash
caddy run
```

This uses the `Caddyfile` in the project root (defaults to `localhost`). Caddy will serve a locally-trusted self-signed certificate at `https://localhost`.

## Configuration

The `Caddyfile` in the project root supports environment variable overrides:

| Variable   | Default     | Description                     |
|------------|-------------|---------------------------------|
| `DOMAIN`   | `localhost` | Domain name for the HTTPS site  |
| `APP_PORT` | `3000`      | Port the Node app listens on    |

The setup script reads `PORT` from `.env` automatically and bakes it into the production Caddyfile.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|-------------|-----|
| Certificate not provisioning | DNS not pointed at server, or ports 80/443 blocked | Check `dig yourdomain.com` resolves to server IP; open firewall ports |
| `502 Bad Gateway` | Node app not running | Start the app: `node server.js` or check your process manager |
| WebSocket errors | Shouldn't happen — Caddy proxies WebSocket by default | Check `journalctl -u caddy` for errors |
| Caddy won't start | Port 443 already in use (e.g., nginx, Apache) | Stop the other service or remove it |

View Caddy logs:
```bash
journalctl -u caddy --no-pager -n 50
```
