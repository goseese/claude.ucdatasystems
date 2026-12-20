#!/usr/bin/env bash
# Prepares a fresh Ubuntu 24.04 EC2 for claude.ucdatasystems.com: packages, Node, PostgreSQL, the
# collab user, nginx with the Let's Encrypt certificate, the firewall, then the MCP server
# (deploy/mcp/install.sh). The web app itself is installed later by deploy/install.sh.
# Safe to run again: every step checks first.
#
# Run once, after the repo is cloned to /opt/claude-collab and DNS points at this server:
#   sudo CERTBOT_EMAIL=you@example.com bash /opt/claude-collab/deploy/setup-server.sh
set -Eeuo pipefail
trap 'echo "setup-server.sh failed at line $LINENO: $BASH_COMMAND" >&2' ERR

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_USER=collab
APP_HOME=/var/lib/claude-collab
SITE=claude.ucdatasystems.com
NODE_MAJOR=24
TIMEZONE="${TIMEZONE:-America/Chicago}"
export DEBIAN_FRONTEND=noninteractive

[ "$(id -u)" = 0 ] || { echo "run as root: sudo bash $0" >&2; exit 1; }
cd "$APP_DIR"

# 1. System packages and updates. unattended-upgrades keeps security fixes coming.
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold upgrade
apt-get -y -q install ca-certificates curl gnupg git unzip openssl build-essential \
    postgresql postgresql-contrib nginx certbot python3-certbot-nginx poppler-utils ufw unattended-upgrades
timedatectl set-timezone "$TIMEZONE"
echo "== packages installed, timezone $TIMEZONE"

# 2. Node from NodeSource, then pm2.
if [ "$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/')" != "$NODE_MAJOR" ]
then
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    apt-get -y -q install nodejs
fi
command -v pm2 >/dev/null || npm install -g pm2 --no-fund --no-audit
echo "== node $(node -v), npm $(npm -v), pm2 $(pm2 -v)"

# 3. The app user. No login shell; the app and pm2 run as this user.
if ! id "$APP_USER" >/dev/null 2>&1
then
    useradd --system --create-home --home-dir "$APP_HOME" --shell /usr/sbin/nologin "$APP_USER"
    echo "== user $APP_USER created"
fi
chmod 750 "$APP_HOME"
install -d -o "$APP_USER" -g "$APP_USER" -m 750 "$APP_HOME/uploads"

# 4. Certificate. Until it exists the full site cannot load, so a plain HTTP site answers the
#    certbot challenge first.
if [ ! -f "/etc/letsencrypt/live/$SITE/fullchain.pem" ]
then
    [ -n "${CERTBOT_EMAIL:-}" ] || { echo "set CERTBOT_EMAIL for the first run (Let's Encrypt expiry notices)" >&2; exit 1; }
    cat > /etc/nginx/sites-available/$SITE <<NGINX_EOF
server
{
    listen 80;
    listen [::]:80;
    server_name $SITE;
    location /.well-known/acme-challenge/ { root /var/www/html; }
}
NGINX_EOF
    ln -sf /etc/nginx/sites-available/$SITE /etc/nginx/sites-enabled/$SITE
    rm -f /etc/nginx/sites-enabled/default
    nginx -t
    systemctl reload nginx
    certbot certonly --webroot -w /var/www/html -d "$SITE" --email "$CERTBOT_EMAIL" --agree-tos --non-interactive
    echo "== certificate issued"
fi

# The two files the site includes come with certbot's nginx plugin; make them if they are missing.
if [ ! -f /etc/letsencrypt/options-ssl-nginx.conf ]
then
    cp "$(find /usr/lib/python3/dist-packages/certbot_nginx -name options-ssl-nginx.conf | head -1)" /etc/letsencrypt/options-ssl-nginx.conf
fi
if [ ! -f /etc/letsencrypt/ssl-dhparams.pem ]
then
    openssl dhparam -out /etc/letsencrypt/ssl-dhparams.pem 2048 2>/dev/null
fi

# certbot reloads nginx after each renewal so the new certificate is used.
install -d /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl reload nginx\n' > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh

# 5. The full nginx site from the repo, checked before it is loaded.
if ! cmp -s deploy/nginx/$SITE.conf /etc/nginx/sites-available/$SITE
then
    cp /etc/nginx/sites-available/$SITE /etc/nginx/sites-available/$SITE.bak 2>/dev/null || true
    cp deploy/nginx/$SITE.conf /etc/nginx/sites-available/$SITE
    ln -sf /etc/nginx/sites-available/$SITE /etc/nginx/sites-enabled/$SITE
    rm -f /etc/nginx/sites-enabled/default
    if ! nginx -t
    then
        echo "nginx -t failed; putting the old site back" >&2
        cp /etc/nginx/sites-available/$SITE.bak /etc/nginx/sites-available/$SITE
        exit 1
    fi
    systemctl reload nginx
    echo "== nginx site installed"
fi

# 6. Firewall: SSH and web only. PostgreSQL, the app and the MCP server listen on loopback.
ufw allow OpenSSH >/dev/null
ufw allow "Nginx Full" >/dev/null
ufw --force enable >/dev/null
echo "== ufw on (OpenSSH, Nginx Full)"

# 7. MCP server, database and its login. Prints the connector URL at the end.
bash "$APP_DIR/deploy/mcp/install.sh"
